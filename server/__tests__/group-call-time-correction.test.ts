import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';

// No environment, device, or database access. Persistence is an isolated transaction fixture.
const fixture = vi.hoisted(() => {
  const state = {
    queue: [] as any[][], periods: [] as any[], events: [] as any[], audit: [] as any[],
    writes: [] as any[], queries: [] as any[], order: [] as string[], failAudit: false,
    beforeLock: undefined as undefined | (() => void), lockedIds: [11], auditTable: null as unknown,
  };
  const db: any = {
    select(projection: any) {
      state.order.push('read');
      const observation: any = { projection };
      state.queries.push(observation);
      const query: any = {};
      for (const method of ['leftJoin', 'innerJoin', 'orderBy', 'limit']) query[method] = () => query;
      query.from = (table: unknown) => { observation.table = table; return query; };
      query.where = (where: unknown) => { observation.where = where; return query; };
      query.for = (lock: string) => { observation.lock = lock; return query; };
      query.then = (resolve: any, reject: any) => Promise.resolve(state.queue.shift() || []).then(resolve, reject);
      return query;
    },
    update(table: unknown) {
      return { set(values: any) { return { async where(where: unknown) {
        state.writes.push({ table, values, where });
        state.events[0] = { ...state.events[0], ...values };
        return [{ affectedRows: 1 }];
      } }; } };
    },
    insert(table: unknown) {
      return { async values(values: any) {
        if (table !== state.auditTable) throw new Error('Unexpected table');
        if (state.failAudit) throw new Error('Synthetic audit failure');
        state.audit.push(values);
      } };
    },
    async transaction(callback: any) {
      const previous = structuredClone(state.events);
      const oldAudit = state.audit.slice();
      state.order.push('begin');
      try { const result = await callback(db); state.order.push('commit'); return result; }
      catch (error) { state.events = previous; state.audit = oldAudit; state.order.push('rollback'); throw error; }
    },
  };
  return { state, db, update: vi.fn(), periods: vi.fn(async () => state.periods),
    lock: vi.fn(async () => { state.order.push('group-lock'); state.beforeLock?.(); return state.lockedIds; }) };
});

vi.mock('../db/connection', () => ({ getDb: vi.fn(async () => fixture.db) }));
vi.mock('../attendance-logic', () => ({ getAdministrativeWorkDate: () => '2026-12-16' }));
vi.mock('../db/payroll-batch-groups', () => ({ lockPayrollGroups: fixture.lock, payrollPeriodsForSchedule: fixture.periods }));
vi.mock('../db', () => ({ updateGroupCallTime: fixture.update }));
vi.mock('../notifications', () => ({ sendNotification: vi.fn() }));

import { auditLog, operationalDayEvents, payrollBatches } from '../../drizzle/schema';
import { updateGroupCallTime, getGroupCallTimeManagement } from '../db/operational-days';
import { restaurantsRouter } from '../routers/restaurants';
import { router } from '../_core/trpc';

const date = '2026-12-15';
const original = { id: 91, eventAt: `${date} 16:00:00`, actorUserId: 3 };
const input = { workDate: date, costCenterId: 1, groupId: 11, time: '17:30',
  expectedEventAt: original.eventAt, actorUserId: 7, actorRole: 'super_admin' };
const request = { workDate: date, costCenterId: 1, groupId: 11, time: '17:30', expectedEventAt: original.eventAt };
function rows(record: any = original) {
  fixture.state.queue.push([{ id: 1, code: 'CC01', name: 'تولان' }], [{ id: 11, name: 'الزراعة' }], record ? [record] : []);
}
const api = (role: string | null) => router({ restaurants: restaurantsRouter }).createCaller({
  user: role ? { id: 7, role } : null,
} as never).restaurants;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(fixture.state, { queue: [], periods: [], events: [{ ...original }], audit: [], writes: [], queries: [],
    order: [], failAudit: false, beforeLock: undefined, lockedIds: [11], auditTable: auditLog });
  fixture.update.mockResolvedValue({ success: true, eventAt: `${date} 17:30:00`, unchanged: false });
});

describe('admin correction of a saved group call', () => {
  it('corrects yesterday on the original row and audits both times while preserving the original recorder', async () => {
    rows();
    await expect(updateGroupCallTime(input)).resolves.toEqual({ success: true, eventAt: `${date} 17:30:00`, unchanged: false });
    expect(fixture.lock).toHaveBeenCalledWith(fixture.db, [11]);
    expect(fixture.periods).toHaveBeenCalledWith(fixture.db, 11, date);
    expect(fixture.state.order.slice(0, 3)).toEqual(['begin', 'group-lock', 'read']);
    expect(fixture.state.writes).toHaveLength(1);
    expect(fixture.state.writes[0]).toMatchObject({ table: operationalDayEvents, values: { eventAt: `${date} 17:30:00` } });
    expect(fixture.state.events[0]).toMatchObject({ id: 91, actorUserId: 3 });
    expect(fixture.state.audit[0]).toMatchObject({ userId: 7, action: 'UPDATE_GROUP_CALL_TIME', recordId: 91 });
    expect(JSON.parse(fixture.state.audit[0].oldValues)).toMatchObject({ eventAt: original.eventAt, groupId: 11, workDate: date });
    expect(JSON.parse(fixture.state.audit[0].newValues)).toMatchObject({ eventAt: `${date} 17:30:00`, actorUserId: 3 });
    const predicate = new MySqlDialect().sqlToQuery(fixture.state.queries[2].where);
    expect(predicate.params).toEqual([date, 1, 11, 'group_called']);
    expect(fixture.state.queries[2].lock).toBe('update');
    expect(fixture.state.queries.filter(query => query.lock === 'update')).toHaveLength(1);
  });

  it.each([['01:09', '2026-12-16 01:09:00'], ['04:39', '2026-12-16 04:39:00'], ['04:40', '2026-12-15 04:40:00']])(
    'keeps %s in the selected operational day and stores %s', async (time, eventAt) => {
      rows(); await expect(updateGroupCallTime({ ...input, time })).resolves.toMatchObject({ eventAt });
      expect(JSON.parse(fixture.state.audit[0].newValues).workDate).toBe(date);
    });

  it.each(['draft', 'pending_accountant', 'approved', 'paid', null])('blocks an overlapping batch of any status: %s', async status => {
    rows(); fixture.state.periods = [{ batchCode: 'B-9', periodStart: date, periodEnd: date, status }];
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('دفعة رواتب') });
    expect(fixture.state.writes).toEqual([]); expect(fixture.state.audit).toEqual([]);
  });

  it('permits unrelated dates and permits correction only after the last overlapping batch disappears', async () => {
    const batch = { periodStart: date, periodEnd: date, status: 'draft' };
    rows(); fixture.state.periods = [{ ...batch, periodStart: '2026-12-16', periodEnd: '2026-12-18' }];
    await expect(updateGroupCallTime(input)).resolves.toMatchObject({ success: true });
    fixture.state.events = [{ ...original }];
    rows(); fixture.state.periods = [batch, { ...batch, status: 'approved' }];
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    rows(); fixture.state.periods = [batch];
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    rows(); fixture.state.periods = [];
    await expect(updateGroupCallTime(input)).resolves.toMatchObject({ success: true });
  });

  it('sees a payroll commit completed while the shared group lock was being acquired', async () => {
    rows(); fixture.state.beforeLock = () => { fixture.state.periods = [{ periodStart: date, periodEnd: date, status: 'draft' }]; };
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.order.indexOf('group-lock')).toBeLessThan(fixture.state.order.indexOf('read'));
    expect(fixture.state.writes).toEqual([]);
  });

  it('rejects stale edits and missing saved records without creating a new call', async () => {
    rows({ ...original, eventAt: `${date} 18:00:00` });
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('أثناء عملك') });
    rows(null); await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fixture.state.writes).toEqual([]); expect(fixture.state.audit).toEqual([]);
  });

  it('fails closed for a missing group or a group outside the selected active center', async () => {
    fixture.state.lockedIds = []; await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    fixture.state.lockedIds = [11]; fixture.state.queue.push([{ id: 1, code: 'CC01', name: 'تولان' }], []);
    await expect(updateGroupCallTime(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
  });

  it('rolls back the changed time when audit persistence fails', async () => {
    rows(); fixture.state.failAudit = true;
    await expect(updateGroupCallTime(input)).rejects.toThrow('Synthetic audit failure');
    expect(fixture.state.events).toEqual([original]); expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.order.at(-1)).toBe('rollback');
  });

  it('makes unchanged retries harmless', async () => {
    rows(); await expect(updateGroupCallTime({ ...input, time: '16:00' })).resolves.toMatchObject({ unchanged: true });
    expect(fixture.state.writes).toEqual([]); expect(fixture.state.audit).toEqual([]);
  });

  it.each(['supervisor_tolan', 'supervisor_malqa', 'restaurant_operations', 'admin_affairs'])('denies %s directly before persistence', async actorRole => {
    await expect(updateGroupCallTime({ ...input, actorRole })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.order).toEqual([]);
  });

  it.each([{ workDate: '2026-12-17' }, { workDate: '2026-09-15' }, { workDate: '2026-02-30' }, { time: '24:00' }, { groupId: 0 }])(
    'rejects invalid or unavailable correction context %j', async patch => {
      await expect(updateGroupCallTime({ ...input, ...patch })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(fixture.state.order).toEqual([]);
    });

  it('offers the correction capability only to admin and retains it when all calls are saved', async () => {
    fixture.state.queue.push([{ id: 1, code: 'CC01', name: 'تولان' }], [{ id: 11, name: 'الزراعة' }],
      [{ groupId: 11, eventAt: original.eventAt, actorName: 'مشرف تولان' }], [], [], []);
    const data = await getGroupCallTimeManagement({ workDate: date, costCenterId: 1, actorUserId: 7, actorRole: 'super_admin' });
    expect(data.canSave).toBe(false); expect(data.canEditSavedTimes).toBe(true);
  });
});

describe('admin group call correction API', () => {
  it('derives the editor from the authenticated admin', async () => {
    await api('super_admin').updateGroupCallTime(request);
    expect(fixture.update).toHaveBeenCalledWith({ ...request, actorUserId: 7, actorRole: 'super_admin' });
  });
  it.each([null, 'admin_affairs', 'supervisor_tolan', 'supervisor_malqa', 'restaurant_operations', 'accountant', 'auditor', 'guard', 'live_attendance_viewer'])(
    'denies %s without calling storage', async role => {
      await expect(api(role).updateGroupCallTime(request)).rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
      expect(fixture.update).not.toHaveBeenCalled();
    });
  it.each([{ actorUserId: 99 }, { workDate: '2026-02-30' }, { time: '24:00' }, { groupId: 0 }, { expectedEventAt: 'old' }])(
    'rejects malformed or spoofed data %j', async patch => {
      await expect(api('super_admin').updateGroupCallTime({ ...request, ...patch } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(fixture.update).not.toHaveBeenCalled();
    });
});

it('uses frozen group scopes with a documented legacy fallback and no batch-status exemption', async () => {
  const actual = await vi.importActual<typeof import('../db/payroll-batch-groups')>('../db/payroll-batch-groups');
  const query: any = { from(table: unknown) { expect(table).toBe(payrollBatches); return query; },
    where(predicate: any) { query.predicate = predicate; return query; }, orderBy() { return []; } };
  actual.payrollPeriodsForSchedule({ select: () => query } as never, 11, date);
  const sql = new MySqlDialect().sqlToQuery(query.predicate);
  expect(sql.sql).toContain('`payroll_batch_groups`');
  expect(sql.sql).toContain('NOT EXISTS');
  expect(sql.sql).toContain('`payroll_batch_items`.`group_id`');
  expect(sql.sql).toContain('`payroll_batches`.`period_end` >= ?');
  expect(sql.sql).not.toContain('`status`');
  expect(sql.params[0]).toBe(date); expect(sql.params.slice(1).every(value => value === 11)).toBe(true);
});
