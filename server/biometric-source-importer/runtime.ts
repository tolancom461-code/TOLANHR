import type { Pool } from 'mysql2/promise';
import { createAttendanceSourceInbox } from '../attendance-source-inbox/service';
import { createMysqlAttendanceSourceInboxStore } from '../attendance-source-inbox/mysql-store';
import { SourceInboxError } from '../attendance-source-inbox/types';
import { readBiometricSourceImportConfig } from './config';
import { createSourcePunchHttpClient } from './http-source';
import { createMysqlSourceImportProgressStore } from './mysql-progress';
import { createBiometricSourceImporter } from './runner';
import { BiometricSourceImportError } from './types';
import { createBiometricDirectoryHttpClient, BiometricDirectorySyncError } from '../biometric-directory/http-source';
import { createBiometricDirectorySync } from '../biometric-directory/sync';
import { createMysqlBiometricDirectoryStore } from '../biometric-directory/mysql-store';
import { BiometricDirectoryError } from '../biometric-directory/types';
import { getSourceAttendancePromotion } from '../attendance-source-promotion/application';
import { scannerChanged, scannerOpen } from '../live-attendance/scanner-events';

async function applicationPool(): Promise<Pool> {
  const { getDb } = await import('../db/connection');
  const database = await getDb();
  const client = database?.$client;
  if (!client || typeof client.promise !== 'function') throw new BiometricSourceImportError('BIOMETRIC_SOURCE_DB_UNAVAILABLE');
  return client.promise();
}

/** Opt-in archive consumer only. The application's shared pool is never closed here. */
export function startBiometricSourceImporter({ env = process.env, getPool = applicationPool,
  diagnostic = (code: string) => console.log(`[Biometric source inbox] ${code}`) }:
  { env?: Record<string, string | undefined>; getPool?: () => Promise<Pool>; diagnostic?: (code: string) => void } = {}): () => void {
  const report = (code: string) => { try { diagnostic(code); } catch { /* Logging cannot change receipt durability. */ } };
  let config;
  try { config = readBiometricSourceImportConfig(env); }
  catch { report('BIOMETRIC_SOURCE_CONFIG_INVALID'); return () => {}; }
  if (!config) return () => {};
  if (/^(?:1|true|yes|on)$/i.test(env.BIOMETRIC_FINAL_EVENTS_IMPORT_ENABLED?.trim() ?? '')) {
    report('BIOMETRIC_SOURCE_IMPORT_MODE_CONFLICT');
    return () => {};
  }
  const settings = config;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let importer: ReturnType<typeof createBiometricSourceImporter> | undefined;
  const live = new AbortController();
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  let following = false;
  const follow = async (cursor: string) => {
    if (stopped || !importer) return;
    following = true;
    const started = Date.now();
    let delay = 0;
    try {
      const page = await importer.follow(cursor, live.signal);
      // Another replica may have persisted this page first.
      if (page.items.length && !stopped) scannerChanged();
      cursor = page.nextCursor;
      // Older services ignore Prefer. Avoid a tight loop during a rolling upgrade.
      if (!page.items.length && Date.now() - started < 14000) delay = scannerOpen() ? 1000 : 5000;
    } catch {
      if (!stopped) report('BIOMETRIC_SOURCE_FOLLOW_RETRY');
      delay = 5000;
    }
    if (!stopped) {
      followTimer = setTimeout(() => void follow(cursor), delay);
      followTimer.unref?.();
    }
  };
  let directoryTimer: ReturnType<typeof setTimeout> | undefined;
  let directorySync: ReturnType<typeof createBiometricDirectorySync> | undefined;
  let promotion: ReturnType<typeof getSourceAttendancePromotion>;
  let promotionTimer: ReturnType<typeof setTimeout> | undefined;
  let poolPromise: Promise<Pool> | undefined;
  const sharedPool = () => {
    if (poolPromise) return poolPromise;
    const pending = Promise.resolve().then(getPool);
    poolPromise = pending;
    void pending.catch(() => { if (poolPromise === pending) poolPromise = undefined; });
    return pending;
  };
  const run = async () => {
    try {
      if (!importer) {
        const pool = await sharedPool();
        if (stopped) return;
        promotion = getSourceAttendancePromotion(pool,env);
        const archive = createAttendanceSourceInbox(createMysqlAttendanceSourceInboxStore(pool, settings.expectedDatabase));
        importer = createBiometricSourceImporter({ source: createSourcePunchHttpClient(settings),
          inbox: { ...(promotion ? { assertReady: archive.assertReady } : archive), async capture(event) {
            const receipt = await (promotion ? promotion.captureBiometric(event) : archive.capture(event));
            if (!receipt.replayed) scannerChanged();
            return receipt;
          } },
          progress: createMysqlSourceImportProgressStore(pool, settings.expectedDatabase, settings.streamId),
          streamId: settings.streamId, pageSize: settings.pageSize, maxPages: settings.maxPages });
      }
      const result = await importer.runOnce();
      if (!following && result.tailCursor != null) void follow(result.tailCursor);
      report(`completed pages=${result.pages} inserted=${result.inserted} replayed=${result.replayed} sweepCompleted=${result.sweepCompleted}`);
    } catch (error) {
      const code = error instanceof BiometricSourceImportError && /^BIOMETRIC_SOURCE_[A-Z_]+$/.test(error.code)
        ? error.code : error instanceof SourceInboxError && /^INBOX_[A-Z_]+$/.test(error.code)
          ? error.code : 'BIOMETRIC_SOURCE_IMPORT_FAILED';
      report(code);
    } finally {
      if (!stopped) { timer = setTimeout(() => { void run(); }, settings.intervalMs); timer.unref?.(); }
    }
  };
  const runDirectory = async () => {
    try {
      if (!directorySync) {
        const pool = await sharedPool();
        if (stopped) return;
        directorySync = createBiometricDirectorySync({ source: createBiometricDirectoryHttpClient(settings),
          cache: createMysqlBiometricDirectoryStore(pool, settings.expectedDatabase), streamId: settings.streamId });
      }
      const result = await directorySync.runOnce();
      report(`directory completed pages=${result.pages} upserted=${result.upserted} sweepCompleted=${result.sweepCompleted}`);
    } catch (error) {
      const code = (error instanceof BiometricDirectorySyncError || error instanceof BiometricDirectoryError)
        && /^BIOMETRIC_DIRECTORY_[A-Z_]+$/.test(error.code)
        ? error.code : 'BIOMETRIC_DIRECTORY_SYNC_FAILED';
      report(code);
    } finally {
      if (!stopped) { directoryTimer = setTimeout(() => { void runDirectory(); }, 60_000); directoryTimer.unref?.(); }
    }
  };
  const runPromotion = async () => {
    try {
      const pool = await sharedPool();
      if (stopped) return;
      promotion ??= getSourceAttendancePromotion(pool,env);
      if (promotion) {
        const result = await promotion.runOnce();
        if (result.processed) {
          scannerChanged();
          report(`promotion completed processed=${result.processed}`);
        }
      }
    } catch { report('SOURCE_PROMOTION_RETRY_PENDING'); }
    finally { if (!stopped) { promotionTimer = setTimeout(() => { void runPromotion(); },2000); promotionTimer.unref?.(); } }
  };
  report(env.BIOMETRIC_SOURCE_PROMOTION_ENABLED === 'true'
    ? 'enabled; biometric promotion armed; durable activation required'
    : 'enabled archive-only; attendance promotion disabled');
  void run();
  if (env.BIOMETRIC_SOURCE_DIRECTORY_ENABLED === 'true') void runDirectory();
  if (env.BIOMETRIC_SOURCE_PROMOTION_ENABLED === 'true') void runPromotion();
  return () => {
    stopped = true;
    live.abort();
    if (followTimer) clearTimeout(followTimer);
    if (timer) clearTimeout(timer);
    if (directoryTimer) clearTimeout(directoryTimer);
    if (promotionTimer) clearTimeout(promotionTimer);
    directorySync?.stop();
  };
}
