import { beforeEach, describe, expect, it, vi } from 'vitest';
import { workersRouter } from '../routers/workers';
import { router } from '../_core/trpc';

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), attach: vi.fn() }));
vi.mock('../db', () => ({ getGuardWorkerByCode: mocks.lookup }));
vi.mock('../biometric-directory/worker-list-links', () => ({ attachWorkerSourceBiometricLinks: mocks.attach }));

const worker = { id: 1, code: 'WRK001', fullName: 'Worker', photoUrl: null, groupName: 'Group',
  status: 'active', biometricPersonCode: null };
const api = router({ workers: workersRouter });
const caller = (role: string | null = 'guard') => api.createCaller({ user: role ? { id: 7, role } : null } as any).workers;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockResolvedValue(worker);
  mocks.attach.mockImplementation(async rows => rows.map((row: any) => ({ ...row,
    sourceBiometricLink: { state: 'unlinked', links: [] } })));
});

describe('guard full-code worker lookup', () => {
  it('trims the exact full code and returns only the limited projection and link summary', async () => {
    mocks.lookup.mockResolvedValue({ ...worker, nationalId: 'private', phone: 'private', dailyRate: 'private',
      qrToken: 'private', manualCode: 'private' });
    expect(await caller().guardLookup({ code: '  WRK001  ' })).toEqual({ worker: { ...worker,
      sourceBiometricLink: { state: 'unlinked', links: [] } } });
    expect(mocks.lookup).toHaveBeenCalledWith('WRK001');
    expect(mocks.attach).toHaveBeenCalledWith([worker]);
  });
  it('returns a missing result and fails closed for duplicate/unavailable lookup', async () => {
    mocks.lookup.mockResolvedValueOnce(null);
    expect(await caller().guardLookup({ code: 'WRK001' })).toEqual({ worker: null });
    expect(mocks.attach).not.toHaveBeenCalled();
    for (const message of ['GUARD_WORKER_CODE_AMBIGUOUS', 'PRIVATE SQL']) {
      mocks.lookup.mockRejectedValueOnce(new Error(message));
      const error = await caller().guardLookup({ code: 'WRK001' }).catch(error => error);
      expect(error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      expect(error.message).not.toContain(message);
    }
  });
  it('preserves unavailable link state and does not turn it into an unlinked worker', async () => {
    mocks.attach.mockResolvedValueOnce([{ ...worker, sourceBiometricLink: { state: 'unavailable', links: [] } }]);
    expect(await caller().guardLookup({ code: 'WRK001' })).toMatchObject({ worker: {
      sourceBiometricLink: { state: 'unavailable', links: [] } } });
  });
  it('denies non-guards, anonymous users, empty inputs, wildcard searches and extra fields before lookup', async () => {
    for (const role of ['super_admin', 'supervisor', 'data_entry', 'unknown']) {
      await expect(caller(role).guardLookup({ code: 'WRK001' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(caller(null).guardLookup({ code: 'WRK001' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    for (const input of [{ code: ' ' }, { code: '%' }, { code: 'WRK*' }, { code: 'WRK001', limit: 50 }]) {
      await expect(caller().guardLookup(input as any)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it('continues to deny the legacy biometric mutation to guards', async () => {
    await expect(caller().setBiometricLink({ workerId: 1, personCode: 'legacy' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
});
