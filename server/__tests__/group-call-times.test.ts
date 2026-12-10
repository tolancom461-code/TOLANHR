import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';

// All persistence is synthetic; these tests never read DATABASE_URL or a real database.
const fixture = vi.hoisted(() => {
  const state = {
    queue: [] as any[][],
    events: [] as any[],
    audit: [] as any[],
    queries: [] as Array<{ table?: unknown; where?: unknown; lock?: string }>,
    writes: [] as unknown[],
    transactions: [] as string[],
    failAudit: false,
    duplicateInsert: false,
    eventTable: null as unknown,
    auditTable: null as unknown,
  };
  const db: any = {
    select: vi.fn((projection: any) => {
      const observation: { table?: unknown; where?: unknown; lock?: string } = {};
      state.queries.push(observation);
      const query: any = {};
      for (const method of ['leftJoin', 'innerJoin', 'orderBy', 'limit']) query[method] = () => query;
      query.from = (table: unknown) => { observation.table = table; return query; };
      query.where = (where: unknown) => { observation.where = where; return query; };
      query.for = (lock: string) => { observation.lock = lock; return query; };
      query.then = (resolve: (value: any) => any, reject: (error: any) => any) => {
        const rows = state.queue.length ? state.queue.shift()! : observation.table === state.eventTable ? state.events : [];
        return Promise.resolve(rows.map(row => Object.fromEntries(Object.keys(projection).map(key => [key, row[key]])))).then(resolve, reject);
      };
      return query;
    }),
    insert: vi.fn((table: unknown) => ({ values: async (value: any) => {
      state.writes.push(table);
      const rows = Array.isArray(value) ? value : [value];
      if (table === state.auditTable) {
        if (state.failAudit) throw new Error('Synthetic audit write failure');
        state.audit.push(...rows);
      } else {
        if (state.duplicateInsert) throw Object.assign(new Error('Synthetic concurrent duplicate'), { code: 'ER_DUP_ENTRY' });
        state.events.push(...rows.map((row, i) => ({ id: state.events.length + i + 1, ...row })));
      }
      return [{ insertId: 1 }];
    } })),
  };
  db.transaction = vi.fn(async (callback: (tx: any) => any) => {
    const oldEvents = state.events.slice();
    const oldAudit = state.audit.slice();
    state.transactions.push('begin');
    try {
      const result = await callback(db);
      state.transactions.push('commit');
      return result;
    } catch (error) {
      state.events = oldEvents;
      state.audit = oldAudit;
      state.transactions.push('rollback');
      throw error;
    }
  });
  return { state, db,
    management: vi.fn(), record: vi.fn(), history: vi.fn() };
});

vi.mock('../db/connection', () => ({ getDb: vi.fn(async () => fixture.db) }));
vi.mock('../attendance-logic', () => ({ getAdministrativeWorkDate: () => '2026-12-09' }));
vi.mock('../db', () => ({ getGroupCallTimeManagement: fixture.management, recordGroupCalls: fixture.record, getGroupCallHistory: fixture.history }));
vi.mock('../notifications', () => ({ sendNotification: vi.fn() }));

import { auditLog, groups, operationalDayEvents } from '../../drizzle/schema';
import { createFinalOperationalRecord, getGroupCallTimeManagement, getGroupCallHistory, recordGroupCalls } from '../db/operational-days';
import { restaurantsRouter } from '../routers/restaurants';
import { router } from '../_core/trpc';

const date = '2026-12-09';
const actor = { actorUserId: 7, actorRole: 'supervisor_tolan' };
const groupRows = [{ id: 11, name: 'الزراعة' }, { id: 12, name: 'النظافة' }];
const input = { ...actor, workDate: date, costCenterId: 1, groupIds: [11, 12], time: '16:00', exceptions: [{ groupId: 12, time: '17:30' }] };

function scopedRows(existing: any[] = [], restricted = false, center = { id: 1, code: 'CC01', name: 'تولان' }) {
  fixture.state.queue.push(
    [{ id: 1, allGroups: restricted ? 0 : 1 }],
    [center],
    [{ allGroups: restricted ? 0 : 1 }],
    ...(restricted ? [[{ groupId: 11 }]] : []),
    restricted ? [groupRows[0]] : groupRows,
    existing,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.state.queue = [];
  fixture.state.events = [];
  fixture.state.audit = [];
  fixture.state.queries = [];
  fixture.state.writes = [];
  fixture.state.transactions = [];
  fixture.state.failAudit = false;
  fixture.state.duplicateInsert = false;
  fixture.state.eventTable = operationalDayEvents;
  fixture.state.auditTable = auditLog;
  fixture.management.mockResolvedValue({ groups: [], closingRecords: [], canSave: true });
  fixture.record.mockResolvedValue({ savedCount: 2, existingCount: 0 });
  fixture.history.mockResolvedValue([]);
});

describe('group call time management data', () => {
  it('shows the saved final time beside its group and preserves unsaved groups', async () => {
    scopedRows([{ groupId: 11, eventAt: '2026-12-10 01:09:00', actorName: 'مشرف تولان' }]);
    const result = await getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: 1 });
    expect(result).toEqual({ canSave: true, closingRecords: [], groups: [
      { ...groupRows[0], callTime: '01:09', eventAt: '2026-12-10 01:09:00', actorName: 'مشرف تولان' },
      { ...groupRows[1], callTime: null, eventAt: null, actorName: null },
    ] });
    expect(fixture.state.writes).toEqual([]);
  });

  it('reads final closing times only for the selected center and operational date without changing group data', async () => {
    scopedRows();
    const closingRecord = { eventType: 'games_closed', eventAt: '2026-12-10 01:30:00', actorName: 'مشرف تولان' };
    fixture.state.queue.push([closingRecord]);
    const result = await getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: 1 });
    expect(result.closingRecords).toEqual([closingRecord]);
    expect(result.groups).toHaveLength(2);
    expect(result.canSave).toBe(true);
    const predicate = new MySqlDialect().sqlToQuery(fixture.state.queries.at(-1)!.where as never);
    expect(predicate.sql).toContain('`operational_day_events`.`work_date` = ?');
    expect(predicate.sql).toContain('`operational_day_events`.`cost_center_id` = ?');
    expect(predicate.sql).toContain('`operational_day_events`.`event_type` in (?, ?)');
    expect(predicate.params).toEqual([date, 1, 'games_closed', 'restaurants_closed']);
    expect(fixture.state.writes).toEqual([]);
  });

  it('shows a center closing record even when no groups are available to the employee', async () => {
    const closingRecord = { eventType: 'restaurants_closed', eventAt: '2026-12-10 02:00:00', actorName: 'مشرف الملقا' };
    fixture.state.queue.push(
      [{ id: 1, allGroups: 1 }], [{ id: 2, code: 'CC06', name: 'الملقا' }], [{ allGroups: 1 }], [], [closingRecord],
    );
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: 'supervisor_malqa', workDate: date, costCenterId: 2 });
    expect(result).toEqual({ groups: [], closingRecords: [closingRecord], canSave: false });
    expect(fixture.state.queries.filter(query => query.table === operationalDayEvents)).toHaveLength(1);
    const predicate = new MySqlDialect().sqlToQuery(fixture.state.queries.at(-1)!.where as never);
    expect(predicate.params).toEqual([date, 2, 'games_closed', 'restaurants_closed']);
    expect(fixture.state.writes).toEqual([]);
  });

  it('filters a scoped employee to assigned active groups in the selected center', async () => {
    scopedRows([], true);
    const result = await getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: 1 });
    expect(result.groups.map(group => group.id)).toEqual([11]);
    const groupQuery = fixture.state.queries.find(query => query.table === groups)!;
    const sql = new MySqlDialect().sqlToQuery(groupQuery.where as never);
    expect(sql.sql).toContain('`groups`.`cost_center_id` = ?');
    expect(sql.sql).toContain('`groups`.`is_active` = ?');
    expect(sql.sql).toContain('`groups`.`id` in (?)');
    expect(sql.params).toEqual([1, 1, 11]);
  });

  it('does not let an operations employee read a different center', async () => {
    fixture.state.queue.push([]);
    await expect(getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: 2 })).rejects.toThrow('ليس لديك صلاحية');
    expect(fixture.state.writes).toEqual([]);
  });

  it('keeps admin affairs read-only and does not offer saving for future work days', async () => {
    fixture.state.queue.push([{ id: 1 }], groupRows, []);
    expect((await getGroupCallTimeManagement({ ...actor, actorRole: 'admin_affairs', workDate: date, costCenterId: 1 })).canSave).toBe(false);
    scopedRows([]);
    expect((await getGroupCallTimeManagement({ ...actor, workDate: '2026-12-10', costCenterId: 1 })).canSave).toBe(false);
  });
});

describe('atomic final group call time saves', () => {
  it('saves the common time and exception together with one audit entry for each group', async () => {
    scopedRows();
    await expect(recordGroupCalls(input)).resolves.toEqual({ savedCount: 2, existingCount: 0 });
    expect(fixture.state.events).toMatchObject([
      { workDate: date, costCenterId: 1, eventType: 'group_called', groupId: 11, eventKey: 'group_called:11', eventAt: `${date} 16:00:00`, actorUserId: 7 },
      { workDate: date, costCenterId: 1, eventType: 'group_called', groupId: 12, eventKey: 'group_called:12', eventAt: `${date} 17:30:00`, actorUserId: 7 },
    ]);
    expect(fixture.state.audit).toHaveLength(2);
    expect(fixture.state.audit.map(entry => entry.recordId)).toEqual([1, 2]);
    expect(fixture.state.audit.every(entry => entry.userId === 7 && entry.action === 'RECORD_GROUP_CALL_TIME')).toBe(true);
    expect(fixture.state.transactions).toEqual(['begin', 'commit']);
    expect(fixture.state.writes.every(table => table === operationalDayEvents || table === auditLog)).toBe(true);
    expect(fixture.state.queries.filter(query => query.lock === 'update')).toHaveLength(2);
  });

  it('keeps after-midnight time on the selected work date while storing the real next calendar date', async () => {
    scopedRows();
    await recordGroupCalls({ ...input, time: '01:09', exceptions: [{ groupId: 12, time: '04:40' }] });
    expect(fixture.state.events.map(event => [event.workDate, event.eventAt])).toEqual([
      [date, '2026-12-10 01:09:00'], [date, '2026-12-09 04:40:00'],
    ]);
  });

  it('rolls back all group records if audit persistence fails', async () => {
    scopedRows(); fixture.state.failAudit = true;
    await expect(recordGroupCalls(input)).rejects.toThrow('Synthetic audit');
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('never overwrites a saved final time or partially saves the remaining groups', async () => {
    fixture.state.events = [{ id: 90, workDate: date, groupId: 11, eventAt: `${date} 15:00:00` }];
    scopedRows([{ id: 90 }]);
    await expect(recordGroupCalls(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.events).toEqual([{ id: 90, workDate: date, groupId: 11, eventAt: `${date} 15:00:00` }]);
    expect(fixture.state.writes).toEqual([]);
  });

  it('maps a concurrent unique-key race to a conflict and rolls back', async () => {
    scopedRows(); fixture.state.duplicateInsert = true;
    await expect(recordGroupCalls(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('rejects an unauthorized, moved or inactive group before writing any of the batch', async () => {
    scopedRows([], true);
    await expect(recordGroupCalls(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('keeps days independent and allows the same groups to be recorded on a different date', async () => {
    scopedRows(); await recordGroupCalls({ ...input, workDate: '2026-12-08' });
    const previous = structuredClone(fixture.state.events);
    scopedRows(); await recordGroupCalls(input);
    expect(fixture.state.events.slice(0, 2)).toEqual(previous);
    expect(fixture.state.events.slice(2).every(row => row.workDate === date)).toBe(true);
  });

  it.each([
    { groupIds: [11, 11] }, { groupIds: [] }, { exceptions: [{ groupId: 99, time: '17:00' }] },
    { exceptions: [{ groupId: 12, time: '17:00' }, { groupId: 12, time: '18:00' }] },
    { time: '25:00' }, { workDate: '2026-02-30' }, { workDate: '2026-12-10' },
    { workDate: '2026-09-15' },
  ])('rejects invalid bulk data before starting a transaction: %j', async patch => {
    await expect(recordGroupCalls({ ...input, ...patch })).rejects.toThrow();
    expect(fixture.state.transactions).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });
});

describe('scoped daily group-call history', () => {
  it.each(['admin_affairs', 'super_admin'])('allows %s to read only group-called records within the requested work-date range and center', async role => {
    fixture.state.queue.push(
      [{ id: 1, code: 'CC01', name: 'تولان' }],
      [{ id: 1, workDate: date, groupId: 11, eventType: 'group_called', eventAt: `${date} 16:00:00` }],
    );
    const result = await getGroupCallHistory({ ...actor, actorRole: role, startDate: date, endDate: date, costCenterId: 1 });
    expect(result).toHaveLength(1);
    const predicate = new MySqlDialect().sqlToQuery(fixture.state.queries.at(-1)!.where as never);
    expect(predicate.sql).toContain('`operational_day_events`.`work_date` >= ?');
    expect(predicate.sql).toContain('`operational_day_events`.`work_date` <= ?');
    expect(predicate.params).toEqual([date, date, 'group_called', 1]);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(['supervisor_tolan', 'supervisor_malqa', 'restaurant_operations'])('denies %s archive reads before querying storage even for an assigned center', async role => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [{ id: 1, code: 'CC01', name: 'تولان' }]);
    await expect(getGroupCallHistory({ ...actor, actorRole: role, startDate: date, endDate: date, costCenterId: 1 }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.queries).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });
});

const roleCenters = [
  { role: 'supervisor_tolan', own: { id: 1, code: 'CC01', name: 'تولان' }, other: { id: 2, code: 'CC06', name: 'الملقا' } },
  { role: 'supervisor_malqa', own: { id: 2, code: 'CC06', name: 'الملقا' }, other: { id: 1, code: 'CC01', name: 'تولان' } },
];

describe('existing final closing-time behavior', () => {
  it.each(roleCenters)('saves $role closing time after midnight on the original operational day', async ({ role, own }) => {
    const type = role === 'supervisor_tolan' ? 'games_closed' : 'restaurants_closed';
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [own], []);
    const result = await createFinalOperationalRecord({
      ...actor, actorRole: role, workDate: date, costCenterId: own.id, type, time: '01:30',
    });
    expect(result).toMatchObject({ workDate: date, costCenterId: own.id, type, eventAt: '2026-12-10 01:30:00' });
    expect(fixture.state.events).toHaveLength(1);
    expect(fixture.state.events[0]).toMatchObject({ workDate: date, costCenterId: own.id, eventType: type,
      eventKey: type, groupId: null, eventAt: '2026-12-10 01:30:00', actorUserId: actor.actorUserId });
    expect(fixture.state.writes).toEqual([operationalDayEvents]);
  });

  it.each(roleCenters)('never replaces an already saved $role closing time', async ({ role, own }) => {
    const type = role === 'supervisor_tolan' ? 'games_closed' : 'restaurants_closed';
    const existing = { id: 90, workDate: date, costCenterId: own.id, eventKey: type, eventType: type, eventAt: '2026-12-10 01:00:00' };
    fixture.state.events.push(existing);
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [own], [{ id: existing.id }]);
    await expect(createFinalOperationalRecord({
      ...actor, actorRole: role, workDate: date, costCenterId: own.id, type, time: '01:30',
    })).rejects.toThrow('تم تثبيت هذا السجل مسبقاً');
    expect(fixture.state.events).toEqual([existing]);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('denies $role saving the opposite type of closing record', async ({ role, own }) => {
    const type = role === 'supervisor_tolan' ? 'restaurants_closed' : 'games_closed';
    await expect(createFinalOperationalRecord({
      ...actor, actorRole: role, workDate: date, costCenterId: own.id, type, time: '01:30',
    })).rejects.toThrow('فقط');
    expect(fixture.state.queries).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('denies $role writing its closing type into the opposite center even if assigned to both', async ({ role, other }) => {
    const type = role === 'supervisor_tolan' ? 'games_closed' : 'restaurants_closed';
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(createFinalOperationalRecord({
      ...actor, actorRole: role, workDate: date, costCenterId: other.id, type, time: '01:30',
    })).rejects.toThrow('متاح لمركز');
    expect(fixture.state.writes).toEqual([]);
  });
});

describe('group-call center restriction supplements assigned centers', () => {
  it.each(roleCenters)('denies $role management reads for the other center even with assigned-center access', async ({ role, other }) => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(getGroupCallTimeManagement({ ...actor, actorRole: role, workDate: date, costCenterId: other.id }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.queries).toHaveLength(2);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('denies $role history reads for the other center before reading any archived calls', async ({ role, other }) => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(getGroupCallHistory({ ...actor, actorRole: role, startDate: date, endDate: date, costCenterId: other.id }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.queries).toHaveLength(0);
    expect(fixture.state.queries.some(query => query.table === operationalDayEvents)).toBe(false);
  });

  it.each(roleCenters)('rolls back a $role bulk request to the other center despite assigned-center access', async ({ role, other }) => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(recordGroupCalls({ ...input, actorRole: role, costCenterId: other.id }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('blocks the existing individual-call write for $role to the other center', async ({ role, other }) => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(createFinalOperationalRecord({
      workDate: date, costCenterId: other.id, type: 'group_called', groupId: 11, time: '16:00',
      actorUserId: 7, actorRole: role,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('continues to save and read $role own assigned center', async ({ role, own }) => {
    scopedRows([], false, own);
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: role, workDate: date, costCenterId: own.id });
    expect(result.groups).toHaveLength(2);
    expect(result.canSave).toBe(true);
    scopedRows([], false, own);
    await expect(recordGroupCalls({ ...input, actorRole: role, costCenterId: own.id })).resolves.toMatchObject({ savedCount: 2 });
    expect(fixture.state.events.every(row => row.costCenterId === own.id)).toBe(true);
  });

  it.each(['admin_affairs', 'super_admin'])('keeps %s management reads available for either center', async role => {
    fixture.state.queue.push([{ id: 2, code: 'CC06', name: 'الملقا' }], groupRows, []);
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: role, workDate: date, costCenterId: 2 });
    expect(result.groups).toHaveLength(2);
    expect(result.canSave).toBe(role === 'super_admin');
  });

  it('keeps the generic operations role within its existing assignment scope without binding it to one center type', async () => {
    scopedRows([], false, { id: 2, code: 'CC06', name: 'الملقا' });
    await expect(recordGroupCalls({ ...input, actorRole: 'restaurant_operations', costCenterId: 2 }))
      .resolves.toMatchObject({ savedCount: 2 });
    expect(fixture.state.events.every(row => row.costCenterId === 2)).toBe(true);
  });
});

const api = (role: string | null) => router({ restaurants: restaurantsRouter }).createCaller({
  user: role ? { id: 7, role } : null,
} as never).restaurants;
const { actorUserId: _actor, actorRole: _role, ...request } = input;

describe('group-call management API', () => {
  it.each(['super_admin', 'supervisor_tolan', 'supervisor_malqa', 'restaurant_operations'])('permits %s to save while deriving the actor on the server', async role => {
    await api(role).recordGroupCalls(request);
    expect(fixture.record).toHaveBeenCalledWith({ ...request, actorUserId: 7, actorRole: role });
  });

  it.each([null, 'admin_affairs', 'accountant', 'auditor', 'finance_manager', 'guard', 'live_attendance_viewer'])('denies %s writes before calling storage', async role => {
    await expect(api(role).recordGroupCalls(request)).rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
    expect(fixture.record).not.toHaveBeenCalled();
  });

  it.each(['admin_affairs', 'super_admin'])('allows %s to read management and history', async role => {
    await api(role).groupCallTimeManagement({ workDate: date, costCenterId: 1 });
    await api(role).groupCallHistory({ startDate: date, endDate: date, costCenterId: 1 });
    expect(fixture.management).toHaveBeenCalledWith({ workDate: date, costCenterId: 1, actorUserId: 7, actorRole: role });
    expect(fixture.history).toHaveBeenCalledWith({ startDate: date, endDate: date, costCenterId: 1, actorUserId: 7, actorRole: role });
  });

  it.each([null, 'supervisor_tolan', 'supervisor_malqa', 'restaurant_operations', 'accountant', 'guard', 'live_attendance_viewer'])('denies %s archive access before calling storage', async role => {
    await expect(api(role).groupCallHistory({ startDate: date, endDate: date, costCenterId: 1 }))
      .rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
    expect(fixture.history).not.toHaveBeenCalled();
    expect(fixture.state.queries).toEqual([]);
  });

  it.each([
    { ...request, actorUserId: 99 }, { ...request, workDate: '2026-02-30' }, { ...request, time: '24:00' },
    { ...request, groupIds: [11, 11] }, { ...request, exceptions: [{ groupId: 99, time: '12:00' }] },
  ])('rejects invalid or spoofed requests before storage: %j', async invalid => {
    await expect(api('super_admin').recordGroupCalls(invalid as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fixture.record).not.toHaveBeenCalled();
  });
});
