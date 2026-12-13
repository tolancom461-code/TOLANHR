import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { createMysqlBiometricDirectoryStore } from '../biometric-directory/mysql-store';

const streamId = '123e4567-e89b-42d3-a456-426614174099';
const otherStream = '123e4567-e89b-42d3-a456-426614174098';
const linkId = '123e4567-e89b-42d3-a456-426614174001';
const input = { streamId, workerId: 1, identityId: '73', actor: 7, expectedLinkId: null };
type Link = { id: string; stream_id: string; source_identity_id: string; worker_id: number };

// A valid installed schema, supplied entirely by the fake connection.
function schemaColumns(table: string) {
  const columns: Array<[string, string, number | null, boolean, string | null]> = [];
  const add = (names: string, type: string, length: number | null, nullable = false, collation: string | null = null) =>
    names.split(' ').forEach(name => columns.push([name, type, length, nullable, collation]));
  if (table === 'attendance_biometric_users') {
    add('stream_id', 'char', 36, false, 'ascii_bin');
    add('source_identity_id device_id device_user_id', 'varchar', 128, false, 'utf8mb4_bin');
    add('display_name device_name', 'varchar', 255, true, 'utf8mb4_bin');
    add('serial_number', 'varchar', 128, true, 'utf8mb4_bin');
    add('status', 'varchar', 16, false, 'ascii_bin');
    add('first_seen_at_utc last_seen_at_utc identity_started_at_utc identity_ended_at_utc', 'datetime', 6, true);
    add('last_synced_at_utc', 'datetime', 6);
  } else {
    add('id stream_id', 'char', 36, false, 'ascii_bin');
    add('source_identity_id device_id_snapshot device_user_id_snapshot', 'varchar', 128, false, 'utf8mb4_bin');
    add('current_source_identity_id serial_number_snapshot', 'varchar', 128, true, 'utf8mb4_bin');
    add('worker_id created_by', 'int', null);
    add('status', 'varchar', 16, false, 'ascii_bin');
    add('display_name_snapshot device_name_snapshot', 'varchar', 255, true, 'utf8mb4_bin');
    add('worker_name_snapshot', 'varchar', 255, false, 'utf8mb4_bin');
    add('created_at_utc', 'datetime', 6);
    add('revoked_by', 'int', null, true); add('revoked_at_utc', 'datetime', 6, true);
  }
  return columns.map(([name, type, size, nullable, collation]) => ({ COLUMN_NAME: name, DATA_TYPE: type,
    CHARACTER_MAXIMUM_LENGTH: type === 'datetime' ? null : size, DATETIME_PRECISION: type === 'datetime' ? size : null,
    IS_NULLABLE: nullable ? 'YES' : 'NO', COLLATION_NAME: collation, COLUMN_DEFAULT: null,
    EXTRA: name === 'current_source_identity_id' ? 'VIRTUAL GENERATED' : '',
    GENERATION_EXPRESSION: name === 'current_source_identity_id' ? "case when status = 'active' then source_identity_id else null end" : '' }));
}
function schemaIndexes(table: string) {
  const specs: Array<[string, number, string[]]> = table === 'attendance_biometric_users'
    ? [['PRIMARY', 0, ['stream_id', 'source_identity_id']], ['idx_biometric_users_roster', 1, ['stream_id', 'status', 'source_identity_id']]]
    : [['PRIMARY', 0, ['id']], ['uq_biometric_worker_identity_active', 0, ['stream_id', 'current_source_identity_id']],
      ['idx_biometric_worker_links_worker', 1, ['worker_id', 'status', 'created_at_utc']],
      ['idx_biometric_worker_links_identity', 1, ['stream_id', 'source_identity_id', 'created_at_utc']]];
  return specs.flatMap(([name, unique, fields]) => fields.map((field, index) => ({ INDEX_NAME: name,
    NON_UNIQUE: unique, SEQ_IN_INDEX: index + 1, COLUMN_NAME: field, SUB_PART: null })));
}

function fixture() {
  const state = { worker: { id: 1, code: 'WRK001', full_name: 'Worker', status: 'active', biometric_person_code: null as string | null },
    identityStatus: 'current', links: [] as Link[], audits: [] as unknown[], auditFails: false, queries: [] as string[] };
  let workerTail = Promise.resolve();
  const connections: any[] = [];
  const getConnection = vi.fn(async () => {
    const pending: Link[] = []; const auditPending: unknown[] = [];
    let releaseWorker: (() => void) | undefined;
    const allLinks = () => [...state.links, ...pending];
    const profile = (identityId: string) => ({ stream_id: streamId, source_identity_id: identityId, device_id: 'device-1',
      device_user_id: identityId === '73' ? '00017' : '00018', display_name: 'Enrollment', device_name: 'Gate',
      serial_number: 'SERIAL', status: state.identityStatus, first_seen_iso: null, last_seen_iso: null, started_iso: null, ended_iso: null });
    const connection = {
      query: vi.fn(async () => [[{ database_name: 'test_database' }]]),
      execute: vi.fn(async (sql: string, params: any[] = []) => {
        state.queries.push(sql);
        if (sql.includes('information_schema.TABLES')) return [[{ ENGINE: 'InnoDB', TABLE_TYPE: 'BASE TABLE', TABLE_COLLATION: 'utf8mb4_bin' }]];
        if (sql.includes('information_schema.COLUMNS')) return [schemaColumns(params[1])];
        if (sql.includes('information_schema.STATISTICS')) return [schemaIndexes(params[1])];
        if (sql.includes('FROM workers WHERE id = ? FOR UPDATE')) {
          const previous = workerTail;
          workerTail = new Promise<void>(resolve => { releaseWorker = resolve; });
          await previous;
          return [[{ ...state.worker }]];
        }
        if (sql.includes('FROM workers WHERE id = ?')) return [[{ ...state.worker }]];
        if (sql.includes('FROM `attendance_biometric_users` u WHERE')) return [[profile(params[1])]];
        if (sql.includes("WHERE stream_id = ? AND source_identity_id = ? AND status = 'active'")) {
          return [allLinks().filter(link => link.stream_id === params[0] && link.source_identity_id === params[1])];
        }
        if (sql.includes("WHERE worker_id = ? AND status = 'active'")) return [allLinks().filter(link => link.worker_id === params[0])];
        if (sql.includes('INSERT INTO `attendance_biometric_worker_links`')) {
          pending.push({ id: params[0], stream_id: params[1], source_identity_id: params[2], worker_id: params[3] });
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO audit_log')) {
          if (state.auditFails) throw new Error('private audit failure');
          auditPending.push({ actor: params[0], workerId: params[1], oldValues: JSON.parse(params[2]), newValues: JSON.parse(params[3]) });
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('WHERE l.id = ?')) {
          const link = allLinks().find(link => link.id === params[0]);
          return [link ? [{ ...profile(link.source_identity_id), ...link, link_id: link.id, linked_iso: '2026-12-13T00:00:00.000000Z' }] : []];
        }
        if (sql.startsWith('SELECT COUNT(*)')) return [[{ total: 0 }]];
        if (sql.includes('LEFT JOIN `attendance_biometric_worker_links`')) return [[]];
        throw new Error(`Unhandled fake SQL: ${sql}`);
      }),
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => { state.links.push(...pending); state.audits.push(...auditPending); pending.length = 0; auditPending.length = 0; releaseWorker?.(); }),
      rollback: vi.fn(async () => { pending.length = 0; auditPending.length = 0; releaseWorker?.(); }),
      release: vi.fn(),
    };
    connections.push(connection);
    return connection;
  });
  return { state, connections, store: createMysqlBiometricDirectoryStore({ getConnection } as unknown as Pool, 'test_database') };
}

describe('guard add-only biometric linking transaction', () => {
  it('locks the worker and identity, inserts once and appends a detailed audit in the same transaction', async () => {
    const lab = fixture();
    const result = await lab.store.setLink(input, 'guard-add-only');
    expect(result.unchanged).toBe(false);
    expect(lab.state.links).toHaveLength(1);
    expect(lab.state.audits).toEqual([{ actor: 7, workerId: 1, oldValues: { sourceBiometricLink: null }, newValues: {
      workerId: 1, workerCode: 'WRK001', workerName: 'Worker', linkId: result.link.linkId, streamId,
      identityId: '73', deviceUserId: '00017', deviceId: 'device-1', deviceName: 'Gate', displayName: 'Enrollment', actor: 7 } }]);
    expect(lab.state.queries.find(sql => sql.includes('FROM workers WHERE id = ? FOR UPDATE'))).toBeDefined();
    expect(lab.state.queries.find(sql => sql.includes('FROM `attendance_biometric_users` u WHERE') && sql.endsWith(' FOR UPDATE'))).toBeDefined();
    expect(lab.connections[0].commit).toHaveBeenCalledTimes(1);
  });
  it('rejects inactive and legacy-linked workers, historical identities, and an active worker link from any stream', async () => {
    for (const scenario of ['inactive', 'legacy', 'historical', 'other-stream'] as const) {
      const lab = fixture();
      if (scenario === 'inactive') lab.state.worker.status = 'inactive';
      if (scenario === 'legacy') lab.state.worker.biometric_person_code = 'LEGACY';
      if (scenario === 'historical') lab.state.identityStatus = 'historical';
      if (scenario === 'other-stream') lab.state.links.push({ id: linkId, stream_id: otherStream, source_identity_id: 'old', worker_id: 1 });
      await expect(lab.store.setLink({ ...input, confirmHistorical: true }, 'guard-add-only')).rejects.toMatchObject({
        code: scenario === 'inactive' ? 'BIOMETRIC_DIRECTORY_WORKER_INACTIVE' : scenario === 'historical'
          ? 'BIOMETRIC_DIRECTORY_HISTORICAL_FORBIDDEN' : scenario === 'legacy' ? 'BIOMETRIC_DIRECTORY_LEGACY_LINK_CONFLICT' : 'BIOMETRIC_DIRECTORY_LINK_CONFLICT' });
      expect(lab.state.audits).toHaveLength(0);
      expect(lab.connections[0].rollback).toHaveBeenCalledTimes(1);
    }
  });
  it('replays a lost successful response without inserting or auditing twice, and never adds a second identity', async () => {
    const lab = fixture();
    const first = await lab.store.setLink(input, 'guard-add-only');
    expect(await lab.store.setLink(input, 'guard-add-only')).toMatchObject({ unchanged: true, link: { linkId: first.link.linkId } });
    await expect(lab.store.setLink({ ...input, identityId: '74' }, 'guard-add-only')).rejects.toMatchObject({ code: 'BIOMETRIC_DIRECTORY_LINK_CONFLICT' });
    expect(lab.state.links).toHaveLength(1); expect(lab.state.audits).toHaveLength(1);
  });
  it('serializes simultaneous different-identity attempts for one worker', async () => {
    const lab = fixture();
    const results = await Promise.allSettled([lab.store.setLink(input, 'guard-add-only'),
      lab.store.setLink({ ...input, identityId: '74', actor: 8 }, 'guard-add-only')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(lab.state.links).toHaveLength(1); expect(lab.state.audits).toHaveLength(1);
  });
  it('rolls back the new link when the existing audit log cannot be written', async () => {
    const lab = fixture(); lab.state.auditFails = true;
    await expect(lab.store.setLink(input, 'guard-add-only')).rejects.toMatchObject({ code: 'BIOMETRIC_DIRECTORY_STORAGE_UNAVAILABLE' });
    expect(lab.state.links).toHaveLength(0); expect(lab.state.audits).toHaveLength(0);
    expect(lab.connections[0].rollback).toHaveBeenCalledTimes(1); expect(lab.connections[0].commit).not.toHaveBeenCalled();
  });
  it('requires eligible current-directory context while retaining linked entries for disabled display', async () => {
    const lab = fixture();
    expect(() => lab.store.listUsers({ streamId }, 'guard-add-only')).toThrow('BIOMETRIC_DIRECTORY_INVALID_INPUT');
    expect(() => lab.store.listUsers({ streamId, currentWorkerId: 1, roster: 'all' }, 'guard-add-only')).toThrow('BIOMETRIC_DIRECTORY_INVALID_INPUT');
    await lab.store.listUsers({ streamId, currentWorkerId: 1 }, 'guard-add-only');
    expect(lab.state.queries.find(sql => sql.startsWith('SELECT COUNT(*)'))).not.toContain('l.id IS NULL');
    lab.state.links.push({ id: linkId, stream_id: otherStream, source_identity_id: 'old', worker_id: 1 });
    await expect(lab.store.listUsers({ streamId, currentWorkerId: 1 }, 'guard-add-only')).rejects.toMatchObject({ code: 'BIOMETRIC_DIRECTORY_LINK_CONFLICT' });
  });
  it('keeps manager multi-link and historical confirmation behavior unchanged', async () => {
    const lab = fixture(); lab.state.identityStatus = 'historical'; lab.state.worker.biometric_person_code = 'LEGACY';
    lab.state.links.push({ id: linkId, stream_id: otherStream, source_identity_id: 'old', worker_id: 1 });
    await expect(lab.store.setLink({ ...input, confirmHistorical: true })).resolves.toMatchObject({ unchanged: false });
    expect(lab.state.links).toHaveLength(2); expect(lab.state.audits).toHaveLength(0);
  });
});
