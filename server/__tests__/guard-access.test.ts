import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import { createServer } from 'node:http';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import superjson from 'superjson';
import { adminProcedure, protectedProcedure, publicProcedure, router } from '../_core/trpc';
import { createGuardHttpGuard, isGuardProcedureAllowed } from '../_core/guard-access';
import type { TrpcContext } from '../_core/context';

const allowedRead = vi.fn(() => ({ success: true }));
const allowedWrite = vi.fn(() => ({ success: true }));
const forbiddenResolver = vi.fn(() => 'private');
const fixtureRouter = router({
  auth: router({
    me: publicProcedure.query(allowedRead),
    logout: publicProcedure.mutation(allowedWrite),
    permissions: protectedProcedure.query(forbiddenResolver),
    localLogin: publicProcedure.mutation(forbiddenResolver),
  }),
  profile: router({
    update: protectedProcedure.mutation(allowedWrite),
    changePassword: protectedProcedure.mutation(allowedWrite),
  }),
  attendance: router({
    getWorkerFromQR: publicProcedure.query(allowedRead),
    confirmAttendance: protectedProcedure.mutation(allowedWrite),
    stats: protectedProcedure.query(allowedRead),
    getPendingCount: protectedProcedure.query(forbiddenResolver),
    updateEvent: protectedProcedure.mutation(forbiddenResolver),
  }),
  groups: router({ list: protectedProcedure.query(allowedRead) }),
  operationalDashboard: router({
    getPresentWorkers: protectedProcedure.query(allowedRead),
    getAbsentWorkers: protectedProcedure.query(allowedRead),
    getLateWorkers: protectedProcedure.query(allowedRead),
    createFlag: protectedProcedure.mutation(forbiddenResolver),
  }),
  workers: router({
    guardLookup: protectedProcedure.query(allowedRead),
    sourceBiometricMode: protectedProcedure.query(allowedRead),
    sourceBiometricUsers: protectedProcedure.query(allowedRead),
    sourceBiometricWorkerLinks: protectedProcedure.query(allowedRead),
    setSourceBiometricLink: protectedProcedure.mutation(allowedWrite),
    list: protectedProcedure.query(forbiddenResolver),
    listWithPagination: protectedProcedure.query(forbiddenResolver),
    getById: protectedProcedure.query(forbiddenResolver),
    getByCode: protectedProcedure.query(forbiddenResolver),
    guardLookupExtra: protectedProcedure.query(forbiddenResolver),
    setSourceBiometricLinks: protectedProcedure.mutation(forbiddenResolver),
    revokeSourceBiometricLink: protectedProcedure.mutation(forbiddenResolver),
  }),
  notifications: router({
    list: protectedProcedure.query(allowedRead),
    unreadCount: protectedProcedure.query(allowedRead),
    markAsRead: protectedProcedure.mutation(allowedWrite),
    markAllAsRead: protectedProcedure.mutation(allowedWrite),
    getVapidPublicKey: protectedProcedure.query(allowedRead),
    savePushSubscription: protectedProcedure.mutation(allowedWrite),
    send: protectedProcedure.mutation(forbiddenResolver),
  }),
  dashboard: router({ stats: protectedProcedure.query(forbiddenResolver) }),
  users: router({ list: adminProcedure.query(forbiddenResolver) }),
  nested: router({ workers: router({ guardLookup: publicProcedure.query(forbiddenResolver) }) }),
});

function context(role: string | null = 'guard'): TrpcContext {
  return { user: role ? { id: 7, role } : null, req: {}, res: {}, requestId: 'guard-access-test' } as TrpcContext;
}

afterEach(() => vi.clearAllMocks());

describe('guard procedure policy', () => {
  it.each([
    'auth.me', 'auth.logout', 'profile.update', 'profile.changePassword',
    'attendance.getWorkerFromQR', 'attendance.confirmAttendance', 'attendance.stats',
    'attendance.scannerPresent',
    'groups.list', 'operationalDashboard.getPresentWorkers', 'operationalDashboard.getAbsentWorkers',
    'operationalDashboard.getLateWorkers', 'workers.guardLookup', 'workers.sourceBiometricMode',
    'workers.sourceBiometricUsers', 'workers.sourceBiometricWorkerLinks', 'workers.setSourceBiometricLink',
    'notifications.list', 'notifications.unreadCount', 'notifications.markAsRead',
    'notifications.markAllAsRead', 'notifications.getVapidPublicKey', 'notifications.savePushSubscription',
  ])('allows the exact supported action %s', path => {
    expect(isGuardProcedureAllowed('guard', path)).toBe(true);
  });

  it.each([
    'auth.localLogin', 'auth.permissions', 'attendance.getPendingCount', 'attendance.record',
    'attendance.scanQR', 'attendance.manualEntry', 'attendance.updateEvent', 'attendance.todayLog',
    'attendance.periodLog', 'attendance.getForReview', 'groups.getById', 'groups.create',
    'workers.list', 'workers.listWithPagination', 'workers.getById', 'workers.getByCode',
    'workers.setBiometricLink', 'workers.revokeSourceBiometricLink', 'workers.uploadPhoto',
    'workers.exportQR', 'payroll.list', 'finance.stats', 'dashboard.stats', 'users.list',
    'notifications.send', 'notifications.listAll', 'notifications.list.extra',
    'workers.guardLookupExtra', 'workers.setSourceBiometricLinks',
    'nested.workers.guardLookup', 'attendance.stats.extra', 'auth.meExtra',
    'unknown.action', '',
  ])('denies unrelated and near-name action %s', path => {
    expect(isGuardProcedureAllowed('guard', path)).toBe(false);
  });

  it.each(['super_admin', 'accountant', 'live_attendance_viewer', undefined])('leaves the separate policy for %s unchanged', role => {
    expect(isGuardProcedureAllowed(role, 'workers.list')).toBe(true);
    expect(isGuardProcedureAllowed(role, 'future.action')).toBe(true);
  });
});

describe('guard tRPC access', () => {
  it('permits all attendance, linking, profile, session, and own-user notification actions', async () => {
    const api = fixtureRouter.createCaller(context());
    const results = await Promise.all([
      api.auth.me(), api.auth.logout(), api.profile.update(), api.profile.changePassword(),
      api.attendance.getWorkerFromQR(), api.attendance.confirmAttendance(), api.attendance.stats(),
      api.groups.list(), api.operationalDashboard.getPresentWorkers(), api.operationalDashboard.getAbsentWorkers(),
      api.operationalDashboard.getLateWorkers(), api.workers.guardLookup(), api.workers.sourceBiometricMode(),
      api.workers.sourceBiometricUsers(), api.workers.sourceBiometricWorkerLinks(), api.workers.setSourceBiometricLink(),
      api.notifications.list(), api.notifications.unreadCount(), api.notifications.markAsRead(),
      api.notifications.markAllAsRead(), api.notifications.getVapidPublicKey(), api.notifications.savePushSubscription(),
    ]);
    expect(results).toHaveLength(22);
    expect(results.every(result => result.success)).toBe(true);
    expect(allowedRead).toHaveBeenCalledTimes(14);
    expect(allowedWrite).toHaveBeenCalledTimes(8);
    expect(forbiddenResolver).not.toHaveBeenCalled();
  });

  it('denies public, protected, admin, near-name, and nested procedures before their resolvers', async () => {
    const api = fixtureRouter.createCaller(context());
    const results = await Promise.allSettled([
      api.auth.localLogin(), api.auth.permissions(), api.attendance.getPendingCount(),
      api.attendance.updateEvent(), api.workers.list(), api.workers.listWithPagination(),
      api.workers.getById(), api.workers.getByCode(), api.workers.guardLookupExtra(),
      api.workers.setSourceBiometricLinks(), api.workers.revokeSourceBiometricLink(),
      api.operationalDashboard.createFlag(), api.notifications.send(), api.dashboard.stats(),
      api.users.list(), api.nested.workers.guardLookup(),
    ]);
    expect(results).toHaveLength(16);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(forbiddenResolver).not.toHaveBeenCalled();
  });

  it('preserves other roles and existing anonymous authentication requirements', async () => {
    const admin = fixtureRouter.createCaller(context('super_admin'));
    expect(await admin.workers.list()).toBe('private');
    expect(await admin.users.list()).toBe('private');
    expect(await fixtureRouter.createCaller(context('accountant')).workers.list()).toBe('private');
    await expect(fixtureRouter.createCaller(context('accountant')).users.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const anonymous = fixtureRouter.createCaller(context(null));
    expect(await anonymous.auth.me()).toEqual({ success: true });
    expect(await anonymous.auth.localLogin()).toBe('private');
    expect(await anonymous.attendance.getWorkerFromQR()).toEqual({ success: true });
    await expect(anonymous.workers.guardLookup()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(anonymous.workers.list()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(anonymous.users.list()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('checks each read and mutation in actual mixed HTTP batches', async () => {
    const paths: string[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api/trpc', (req, _res, next) => { paths.push(req.path); next(); });
    app.use('/api/trpc', createExpressMiddleware({ router: fixtureRouter, createContext: () => context() }));
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing local test port');
      const client = createTRPCProxyClient<typeof fixtureRouter>({
        links: [httpBatchLink({ url: `http://127.0.0.1:${address.port}/api/trpc`, transformer: superjson })],
      });
      const reads = await Promise.allSettled([client.workers.guardLookup.query(), client.workers.list.query()]);
      expect(reads[0]).toMatchObject({ status: 'fulfilled', value: { success: true } });
      expect(reads[1]).toMatchObject({ status: 'rejected', reason: { data: { code: 'FORBIDDEN' } } });
      const writes = await Promise.allSettled([
        client.workers.setSourceBiometricLink.mutate(), client.attendance.updateEvent.mutate(),
      ]);
      expect(writes[0]).toMatchObject({ status: 'fulfilled', value: { success: true } });
      expect(writes[1]).toMatchObject({ status: 'rejected', reason: { data: { code: 'FORBIDDEN' } } });
      expect(paths).toEqual([
        '/workers.guardLookup,workers.list', '/workers.setSourceBiometricLink,attendance.updateEvent',
      ]);
      expect(allowedRead).toHaveBeenCalledTimes(1);
      expect(allowedWrite).toHaveBeenCalledTimes(1);
      expect(forbiddenResolver).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

describe('guard non-tRPC HTTP access', () => {
  const invoke = async (path: string, method = 'GET', role: string | null = 'guard') => {
    const authenticate = vi.fn(async () => role ? { role } : null);
    const next = vi.fn();
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await createGuardHttpGuard(authenticate)(
      { path, method } as Request, response as unknown as Response, next,
    );
    return { authenticate, next, response };
  };

  it.each([
    '/health', '/oauth/callback', '/biometric-bridge/v1/health', '/biometric-bridge/v1/final-events',
    '/workers/photo', '/future-private-api', '/csrf-token/', '/trpc-other',
  ])('denies direct API %s for guard', async path => {
    const result = await invoke(path);
    expect(result.authenticate).toHaveBeenCalledTimes(1);
    expect(result.response.status).toHaveBeenCalledWith(403);
    expect(result.response.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'FORBIDDEN' }));
    expect(result.next).not.toHaveBeenCalled();
  });

  it('allows GET CSRF and delegates every tRPC path to procedure checks without HTTP authentication', async () => {
    for (const [path, method] of [
      ['/csrf-token', 'GET'], ['/trpc', 'POST'], ['/trpc/', 'GET'],
      ['/trpc/workers.guardLookup,workers.list', 'GET'], ['/trpc/workers.setSourceBiometricLink', 'POST'],
    ]) {
      const result = await invoke(path, method);
      expect(result.next).toHaveBeenCalledTimes(1);
      expect(result.authenticate).not.toHaveBeenCalled();
      expect(result.response.status).not.toHaveBeenCalled();
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const result = await invoke('/csrf-token', method);
      expect(result.response.status).toHaveBeenCalledWith(403);
      expect(result.next).not.toHaveBeenCalled();
    }
  });

  it('leaves other roles, anonymous requests, and failed session authentication to existing HTTP handlers', async () => {
    for (const role of ['super_admin', 'accountant', 'live_attendance_viewer', null]) {
      const result = await invoke('/future-private-api', 'POST', role);
      expect(result.next).toHaveBeenCalledTimes(1);
      expect(result.response.status).not.toHaveBeenCalled();
    }
    const next = vi.fn();
    const response = { status: vi.fn(), json: vi.fn() };
    await createGuardHttpGuard(async () => { throw new Error('No session'); })(
      { path: '/future-private-api', method: 'GET' } as Request, response as unknown as Response, next,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).not.toHaveBeenCalled();
  });
});
