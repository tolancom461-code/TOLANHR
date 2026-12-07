import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import { createServer } from 'node:http';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import superjson from 'superjson';
import { adminProcedure, protectedProcedure, publicProcedure, router } from '../_core/trpc';
import { createLiveAttendanceViewerHttpGuard } from '../_core/live-attendance-viewer-access';
import type { TrpcContext } from '../_core/context';

const allowedRead = vi.fn(() => ({ present: 4 }));
const allowedWrite = vi.fn(() => ({ success: true }));
const forbiddenResolver = vi.fn(() => 'private');
const fixtureRouter = router({
  auth: router({
    me: publicProcedure.query(() => ({ role: 'live_attendance_viewer' })),
    logout: publicProcedure.mutation(() => ({ success: true })),
    permissions: protectedProcedure.query(forbiddenResolver),
    localLogin: publicProcedure.mutation(forbiddenResolver),
  }),
  liveAttendance: router({
    report: protectedProcedure.query(allowedRead),
    saveWorkerRate: protectedProcedure.mutation(allowedWrite),
    reportExtra: protectedProcedure.query(forbiddenResolver),
    saveWorkerRates: protectedProcedure.mutation(forbiddenResolver),
  }),
  workers: router({ list: protectedProcedure.query(forbiddenResolver) }),
  attendance: router({
    getWorkerFromQR: publicProcedure.query(forbiddenResolver),
    updateEvent: protectedProcedure.mutation(forbiddenResolver),
  }),
  dashboard: router({ stats: protectedProcedure.query(forbiddenResolver) }),
  users: router({ list: adminProcedure.query(forbiddenResolver) }),
  nested: router({ liveAttendance: router({ report: publicProcedure.query(forbiddenResolver) }) }),
});

function context(role: string | null = 'live_attendance_viewer'): TrpcContext {
  return { user: role ? { id: 7, role } : null, req: {}, res: {}, requestId: 'viewer-access-test' } as TrpcContext;
}

afterEach(() => vi.clearAllMocks());

describe('restricted report viewer tRPC access', () => {
  it('permits only the report, worker rate changes, and session inspection/logout', async () => {
    const api = fixtureRouter.createCaller(context());
    expect(await api.auth.me()).toEqual({ role: 'live_attendance_viewer' });
    expect(await api.auth.logout()).toEqual({ success: true });
    expect(await api.liveAttendance.report()).toEqual({ present: 4 });
    expect(await api.liveAttendance.saveWorkerRate()).toEqual({ success: true });
    expect(allowedRead).toHaveBeenCalledTimes(1);
    expect(allowedWrite).toHaveBeenCalledTimes(1);
    expect(forbiddenResolver).not.toHaveBeenCalled();
  });

  it('denies public, protected, admin and similarly named/cross-router procedures before their resolvers', async () => {
    const api = fixtureRouter.createCaller(context());
    const rejected = await Promise.allSettled([
      api.auth.permissions(), api.auth.localLogin(), api.workers.list(),
      api.attendance.getWorkerFromQR(), api.attendance.updateEvent(),
      api.dashboard.stats(), api.users.list(), api.liveAttendance.reportExtra(),
      api.liveAttendance.saveWorkerRates(), api.nested.liveAttendance.report(),
    ]);
    expect(rejected).toHaveLength(10);
    for (const result of rejected) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(forbiddenResolver).not.toHaveBeenCalled();
  });

  it('preserves existing authenticated and anonymous access behavior', async () => {
    const admin = fixtureRouter.createCaller(context('super_admin'));
    expect(await admin.workers.list()).toBe('private');
    expect(await admin.users.list()).toBe('private');
    expect(await admin.attendance.getWorkerFromQR()).toBe('private');
    const anonymous = fixtureRouter.createCaller(context(null));
    expect(await anonymous.attendance.getWorkerFromQR()).toBe('private');
    await expect(anonymous.workers.list()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(fixtureRouter.createCaller(context('accountant')).users.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('checks each item of an actual HTTP batch instead of trusting its allowed report item', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/trpc', createExpressMiddleware({ router: fixtureRouter, createContext: () => context() }));
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing local test port');
      const client = createTRPCProxyClient<typeof fixtureRouter>({
        links: [httpBatchLink({ url: `http://127.0.0.1:${address.port}/api/trpc`, transformer: superjson })],
      });
      const results = await Promise.allSettled([client.liveAttendance.report.query(), client.workers.list.query()]);
      expect(results[0]).toMatchObject({ status: 'fulfilled', value: { present: 4 } });
      expect(results[1]).toMatchObject({ status: 'rejected', reason: { data: { code: 'FORBIDDEN' } } });
      expect(allowedRead).toHaveBeenCalledTimes(1);
      const writes = await Promise.allSettled([client.liveAttendance.saveWorkerRate.mutate(), client.attendance.updateEvent.mutate()]);
      expect(writes[0]).toMatchObject({ status: 'fulfilled', value: { success: true } });
      expect(writes[1]).toMatchObject({ status: 'rejected', reason: { data: { code: 'FORBIDDEN' } } });
      expect(allowedWrite).toHaveBeenCalledTimes(1);
      expect(forbiddenResolver).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

describe('restricted report viewer non-tRPC API access', () => {
  const invoke = async (path: string, method = 'GET', role: string | null = 'live_attendance_viewer') => {
    const authenticate = vi.fn(async () => role ? { role } : null);
    const next = vi.fn();
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await createLiveAttendanceViewerHttpGuard(authenticate)(
      { path, method } as Request, response as unknown as Response, next,
    );
    return { authenticate, next, response };
  };

  it.each(['/health', '/oauth/callback', '/biometric-bridge/v1/health', '/biometric-bridge/v1/final-events', '/future-private-api', '/csrf-token/'])('denies %s with this account', async path => {
    const result = await invoke(path);
    expect(result.response.status).toHaveBeenCalledWith(403);
    expect(result.next).not.toHaveBeenCalled();
  });

  it('allows CSRF token retrieval and delegates all tRPC requests to the per-procedure guard', async () => {
    for (const [path, method] of [['/csrf-token', 'GET'], ['/trpc/liveAttendance.report,workers.list', 'GET'], ['/trpc/liveAttendance.saveWorkerRate', 'POST']]) {
      const result = await invoke(path, method);
      expect(result.next).toHaveBeenCalledTimes(1);
      expect(result.authenticate).not.toHaveBeenCalled();
      expect(result.response.status).not.toHaveBeenCalled();
    }
    expect((await invoke('/csrf-token', 'POST')).response.status).toHaveBeenCalledWith(403);
  });

  it('preserves other role/public HTTP handling and route-specific authentication', async () => {
    for (const role of ['super_admin', 'guard', null]) {
      const result = await invoke('/health', 'GET', role);
      expect(result.next).toHaveBeenCalledTimes(1);
      expect(result.response.status).not.toHaveBeenCalled();
    }
    const next = vi.fn();
    const response = { status: vi.fn(), json: vi.fn() };
    await createLiveAttendanceViewerHttpGuard(async () => { throw new Error('No session'); })(
      { path: '/biometric-bridge/v1/health', method: 'GET' } as Request, response as unknown as Response, next,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).not.toHaveBeenCalled();
  });
});
