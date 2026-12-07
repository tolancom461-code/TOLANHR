import { beforeEach, describe, expect, it, vi } from 'vitest';
import { users } from '../../drizzle/schema';
import { ROLE_PERMISSIONS } from '../permissions';
import { router } from '../_core/trpc';
import { usersRouter } from '../routers/users';
import { createLiveAttendanceProcedures } from '../live-attendance/router';

const db = vi.hoisted(() => ({
  getUserById: vi.fn(),
  updateUserRole: vi.fn(),
  logAudit: vi.fn(),
  getDb: vi.fn(),
}));
vi.mock('../db', () => db);
vi.mock('../notifications', () => ({ sendNotification: vi.fn() }));

const caller = (role: string) => router({ users: usersRouter }).createCaller({
  user: { id: 7, role },
} as never);

beforeEach(() => {
  vi.clearAllMocks();
  db.getUserById.mockResolvedValue({ id: 17, role: 'guard' });
  db.updateUserRole.mockResolvedValue(undefined);
  db.logAudit.mockResolvedValue(undefined);
});

describe('live attendance viewer role registration', () => {
  it('adds the role without removing existing persisted roles and grants only the report page', () => {
    expect(users.role.enumValues).toContain('live_attendance_viewer');
    expect(users.role.enumValues).toEqual([
      'guard', 'supervisor', 'supervisor_tolan', 'supervisor_malqa', 'admin_affairs', 'accountant',
      'operations_cost_accountant', 'auditor', 'finance_manager', 'executive', 'super_admin',
      'restaurant_operations', 'data_entry', 'live_attendance_viewer',
    ]);
    const permissions = ROLE_PERMISSIONS.live_attendance_viewer;
    expect(permissions.labelAr).toBe('استعراض');
    expect(permissions.pages).toEqual(['liveAttendanceReport']);
    expect(Object.entries(permissions).filter(([, value]) => value === true).map(([key]) => key).sort())
      .toEqual(['canEditAttendanceLog', 'canViewAttendanceLog']);
  });

  it('lets the super admin assign the new role and records the reason', async () => {
    const input = { userId: 17, role: 'live_attendance_viewer' as const, reason: 'متابعة الحضور اليومي' };
    await expect(caller('super_admin').users.updateRole(input)).resolves.toEqual({ success: true });
    expect(db.updateUserRole).toHaveBeenCalledWith(17, 'live_attendance_viewer');
    expect(db.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7, recordId: 17, action: 'UPDATE_USER_ROLE',
      newValues: { role: 'live_attendance_viewer', reason: input.reason },
    }));
    expect(await caller('super_admin').users.getRoles()).toContainEqual(expect.objectContaining({
      value: 'live_attendance_viewer', labelAr: 'استعراض',
    }));
  });

  it.each(['admin_affairs', 'accountant', 'live_attendance_viewer'])('does not let %s assign roles', async role => {
    await expect(caller(role).users.updateRole({
      userId: 17, role: 'live_attendance_viewer', reason: 'محاولة تغيير دور',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.updateUserRole).not.toHaveBeenCalled();
    expect(db.logAudit).not.toHaveBeenCalled();
  });
});

describe('live attendance viewer report permissions', () => {
  it('reads the report and saves or resets a worker amount using the authenticated actor', async () => {
    const read = vi.fn(async () => ({ groups: [], workers: [], movements: [], directoryAvailable: true }));
    const saveWorkerRate = vi.fn(async () => {});
    const load = vi.fn(async () => ({ read, saveWorkerRate }));
    const api = router({ liveAttendance: router(createLiveAttendanceProcedures(load)) }).createCaller({
      user: { id: 17, role: 'live_attendance_viewer' },
    } as never);
    const date = '2026-12-07';
    await api.liveAttendance.report({ date });
    expect(read).toHaveBeenCalledWith(date);
    await api.liveAttendance.saveWorkerRate({ date, workerId: 12, amount: '160.00', expectedAmount: null });
    await api.liveAttendance.saveWorkerRate({ date, workerId: 12, amount: null, expectedAmount: '160.00' });
    expect(saveWorkerRate).toHaveBeenNthCalledWith(1,
      { date, workerId: 12, amount: '160.00', expectedAmount: null }, 17);
    expect(saveWorkerRate).toHaveBeenNthCalledWith(2,
      { date, workerId: 12, amount: null, expectedAmount: '160.00' }, 17);
  });
});
