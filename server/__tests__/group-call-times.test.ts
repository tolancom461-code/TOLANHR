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
    $client: { promise: () => ({}) },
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
        const firstId = state.events.length + 1;
        state.events.push(...rows.map((row, i) => ({ id: firstId + i, ...row })));
        return [{ insertId: firstId }];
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
    management: vi.fn(), record: vi.fn(), departures: vi.fn(), closing: vi.fn(), history: vi.fn() };
});

vi.mock('../live-attendance/mysql-store', () => ({ readPresentWorkerIds: vi.fn(async () => [1, 2, 3, 4, 5]) }));
vi.mock('../db/connection', () => ({ getDb: vi.fn(async () => fixture.db) }));
vi.mock('../attendance-logic', () => ({ getAdministrativeWorkDate: () => '2026-12-09' }));
vi.mock('../db', () => ({ getGroupCallTimeManagement: fixture.management, recordGroupCalls: fixture.record,
  recordGroupDepartures: fixture.departures, recordTolanClosingTime: fixture.closing, getGroupCallHistory: fixture.history }));
vi.mock('../notifications', () => ({ sendNotification: vi.fn() }));

import { auditLog, groups, operationalDayEvents } from '../../drizzle/schema';
import { getGroupCallSummary, createFinalOperationalRecord, getGroupCallTimeManagement, getGroupCallHistory, recordGroupCalls,
  recordGroupDepartures, recordTolanClosingTime } from '../db/operational-days';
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
  fixture.management.mockResolvedValue({ groups: [], closingRecords: [], departureRecords: [], tolanClosingRecords: [], canSave: true, canSaveDepartures: true });
  fixture.record.mockResolvedValue({ savedCount: 2, existingCount: 0 });
  fixture.departures.mockResolvedValue({ savedCount: 2, existingCount: 0 });
  fixture.closing.mockResolvedValue({ id: 1 });
  fixture.history.mockResolvedValue([]);
});

describe('group call summary', () => {
  it('counts workers once using destination, daily assignment, dated source or official group', async () => {
    scopedRows([{ id: 11, at: '2026-12-10 01:09:00' }]);
    fixture.state.queue.push([
      { workerId: 1, official: 11, destination: 99 },
      { workerId: 2, official: 99, destination: 11, assigned: 99 },
      { workerId: 2, official: 99, destination: 11 },
      { workerId: 3, official: 11, assigned: 12 },
      { workerId: 4, official: 99, source: 11 },
      { workerId: 5, official: 12 },
    ]);
    expect(await getGroupCallSummary(input)).toEqual([
      { ...groupRows[0], callTime: '01:09', count: 2 },
      { ...groupRows[1], callTime: null, count: 2 },
    ]);
    expect(fixture.state.writes).toEqual([]);
  });

  it('omits the source group when its only worker moved outside the supervisor scope', async () => {
    scopedRows([], true);
    fixture.state.queue.push([{ workerId: 1, official: 11, destination: 12 }]);
    expect(await getGroupCallSummary(input)).toEqual([]);
  });

  it.each([
    ['supervisor_tolan', 'CC01', 'تولان'],
    ['supervisor_malqa', 'CC06', 'الملقا'],
  ])('only returns assigned groups for %s even when another group has attendance', async (actorRole, code, name) => {
    scopedRows([], true, { id: 1, code, name });
    fixture.state.queue.push([{ workerId: 1, official: 12 }, { workerId: 2, official: 12, destination: 11 }]);
    expect(await getGroupCallSummary({ ...input, actorRole })).toEqual([{ ...groupRows[0], callTime: null, count: 1 }]);
    const query = fixture.state.queries.find(item => item.table === groups)!;
    const predicate = new MySqlDialect().sqlToQuery(query.where as never);
    expect(predicate.sql).toContain('`groups`.`id` in (?)');
    expect(predicate.params).toContain(11);
  });

  it('omits a zero group even with a saved call time and full center access', async () => {
    scopedRows([{ id: 12, at: '2026-12-09 15:00:00' }]);
    fixture.state.queue.push([{ workerId: 1, official: 11 }]);
    expect(await getGroupCallSummary(input)).toEqual([{ ...groupRows[0], callTime: null, count: 1 }]);
  });

  it('rejects a Tolan supervisor requesting Malqa', async () => {
    scopedRows([], false, { id: 1, code: 'CC06', name: 'الملقا' });
    await expect(getGroupCallSummary(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('group call time management data', () => {
  it('shows the saved final time beside its group and preserves unsaved groups', async () => {
    scopedRows([{ groupId: 11, eventAt: '2026-12-10 01:09:00', actorName: 'مشرف تولان' }]);
    const result = await getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: 1 });
    expect(result).toEqual({ canSave: true, canSaveDepartures: true, closingRecords: [], departureRecords: [], tolanClosingRecords: [], groups: [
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
    const closingQuery = fixture.state.queries.find(query => query.table === operationalDayEvents
      && new MySqlDialect().sqlToQuery(query.where as never).params.includes('restaurants_closed'))!;
    const predicate = new MySqlDialect().sqlToQuery(closingQuery.where as never);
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
    expect(result).toEqual({ groups: [], closingRecords: [closingRecord], departureRecords: [], tolanClosingRecords: [], canSave: false, canSaveDepartures: false });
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

describe('additional group departure and Tolan closing management', () => {
  it.each(roleCenters)('reads $role departures independently of call times and scopes them to the assigned active groups', async ({ role, own }) => {
    scopedRows([], true, own);
    const departure = { eventType: 'group_departure_agreed', groupId: 11, eventAt: '2026-12-10 02:00:00', actorName: 'موظف التشغيل' };
    fixture.state.queue.push([], [departure], []);
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: role, workDate: date, costCenterId: own.id });
    expect(result.groups).toEqual([{ ...groupRows[0], callTime: null, eventAt: null, actorName: null }]);
    expect(result.departureRecords).toEqual([{ groupId: 11, eventAt: departure.eventAt, actorName: departure.actorName }]);
    expect(result.canSave).toBe(true);
    expect(result.canSaveDepartures).toBe(false);
    const query = fixture.state.queries.find(row => row.table === operationalDayEvents
      && new MySqlDialect().sqlToQuery(row.where as never).params.includes('group_departure_agreed'))!;
    const predicate = new MySqlDialect().sqlToQuery(query.where as never);
    expect(predicate.params).toEqual([date, own.id, 'group_departure_agreed', 11]);
    expect(fixture.state.writes).toEqual([]);
  });

  it('reads separate park, ride and gate closing times without requiring groups or conflating the legacy record', async () => {
    const center = roleCenters[0].own;
    const park = { eventType: 'games_closed', eventAt: `${date} 23:00:00`, actorName: 'موظف تولان' };
    const rides = { eventType: 'rides_closed', eventAt: `${date} 23:30:00`, actorName: 'موظف تولان' };
    const gate = { eventType: 'main_gate_closed', eventAt: '2026-12-10 01:00:00', actorName: 'موظف تولان' };
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [center], [{ allGroups: 1 }], [], [park], [rides, gate]);
    const result = await getGroupCallTimeManagement({ ...actor, workDate: date, costCenterId: center.id });
    expect(result).toMatchObject({ groups: [], closingRecords: [park], tolanClosingRecords: [rides, gate], departureRecords: [], canSaveDepartures: false });
    expect(fixture.state.writes).toEqual([]);
  });

  it('does not query Tolan-only closing records for Malqa', async () => {
    scopedRows([], false, roleCenters[1].own);
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: 'supervisor_malqa', workDate: date, costCenterId: 2 });
    expect(result.tolanClosingRecords).toEqual([]);
    expect(fixture.state.queries.filter(query => query.table === operationalDayEvents)
      .some(query => new MySqlDialect().sqlToQuery(query.where as never).params.includes('rides_closed'))).toBe(false);
    expect(result.canSaveDepartures).toBe(true);
  });

  it('keeps departures read-only for administrative readers and future days', async () => {
    fixture.state.queue.push([roleCenters[0].own], groupRows, [], [], [], []);
    expect((await getGroupCallTimeManagement({ ...actor, actorRole: 'admin_affairs', workDate: date, costCenterId: 1 })).canSaveDepartures).toBe(false);
    scopedRows();
    expect((await getGroupCallTimeManagement({ ...actor, workDate: '2026-12-10', costCenterId: 1 })).canSaveDepartures).toBe(false);
  });

  it('does not offer departure writes at unrelated centers while preserving existing call-time behavior', async () => {
    scopedRows([], false, { id: 9, code: 'CC99', name: 'مركز آخر' });
    const result = await getGroupCallTimeManagement({ ...actor, actorRole: 'restaurant_operations', workDate: date, costCenterId: 9 });
    expect(result.canSave).toBe(true);
    expect(result.canSaveDepartures).toBe(false);
    expect(result.departureRecords).toEqual([]);
    expect(result.tolanClosingRecords).toEqual([]);
  });
});

describe('atomic agreed group departure saves', () => {
  it.each(roleCenters)('saves the common departure and exception in $role center on the original work date after midnight', async ({ role, own }) => {
    scopedRows([], false, own);
    await expect(recordGroupDepartures({ ...input, actorRole: role, costCenterId: own.id, time: '01:30', exceptions: [{ groupId: 12, time: '04:40' }] }))
      .resolves.toEqual({ savedCount: 2, existingCount: 0 });
    expect(fixture.state.events).toMatchObject([
      { eventType: 'group_departure_agreed', eventKey: 'group_departure_agreed:11', workDate: date, eventAt: '2026-12-10 01:30:00', costCenterId: own.id },
      { eventType: 'group_departure_agreed', eventKey: 'group_departure_agreed:12', workDate: date, eventAt: `${date} 04:40:00`, costCenterId: own.id },
    ]);
    expect(fixture.state.audit.map(row => [row.action, row.recordId])).toEqual([['RECORD_GROUP_DEPARTURE_TIME', 1], ['RECORD_GROUP_DEPARTURE_TIME', 2]]);
    expect(fixture.state.transactions).toEqual(['begin', 'commit']);
  });

  it('keeps the group call and departure as separate final records for the same work day and group', async () => {
    scopedRows(); await recordGroupCalls(input);
    const originalCalls = fixture.state.events.slice();
    scopedRows(); await recordGroupDepartures({ ...input, time: '23:45', exceptions: [] });
    expect(fixture.state.events.slice(0, 2)).toEqual(originalCalls);
    expect(fixture.state.events.map(row => row.eventKey)).toEqual(['group_called:11', 'group_called:12', 'group_departure_agreed:11', 'group_departure_agreed:12']);
    expect(fixture.state.events.slice(2).every(row => row.eventAt === `${date} 23:45:00`)).toBe(true);
  });

  it('rolls back all departure records when audit persistence fails', async () => {
    scopedRows(); fixture.state.failAudit = true;
    await expect(recordGroupDepartures(input)).rejects.toThrow('Synthetic audit');
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('refuses to overwrite an already-final departure', async () => {
    scopedRows([{ id: 99 }]);
    await expect(recordGroupDepartures(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.writes).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('maps a concurrent departure duplicate to CONFLICT with no partial records', async () => {
    scopedRows(); fixture.state.duplicateInsert = true;
    await expect(recordGroupDepartures(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it.each(['admin_affairs', 'accountant', 'guard', 'live_attendance_viewer'])('denies %s before reading or writing departures', async role => {
    await expect(recordGroupDepartures({ ...input, actorRole: role })).rejects.toThrow('ليس لديك صلاحية');
    expect(fixture.state.queries).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });

  it.each(roleCenters)('denies $role departure writes into the opposite center even when assigned to both', async ({ role, other }) => {
    fixture.state.queue.push([{ id: 1, allGroups: 1 }], [other]);
    await expect(recordGroupDepartures({ ...input, actorRole: role, costCenterId: other.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
  });

  it('denies departures at an unrelated center for the generic operations role', async () => {
    scopedRows([], false, { id: 9, code: 'CC99', name: 'مركز آخر' });
    await expect(recordGroupDepartures({ ...input, actorRole: 'restaurant_operations', costCenterId: 9 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
  });

  it('refuses a group outside the assigned active groups without partial departure saves', async () => {
    scopedRows([], true);
    await expect(recordGroupDepartures(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
  });
});

describe('atomic additional Tolan closing saves', () => {
  const closingInput = { ...actor, workDate: date, costCenterId: 1, type: 'rides_closed' as const, time: '01:30' };
  const closingScope = (existing: any[] = []) => fixture.state.queue.push([{ id: 1, allGroups: 1 }], [roleCenters[0].own], existing);

  it.each(['rides_closed', 'main_gate_closed'] as const)('saves %s and its audit atomically with the correct operational day', async type => {
    closingScope();
    const result = await recordTolanClosingTime({ ...closingInput, type });
    expect(result).toMatchObject({ id: 1, workDate: date, type, eventAt: '2026-12-10 01:30:00' });
    expect(fixture.state.events).toMatchObject([{ eventType: type, eventKey: type, costCenterId: 1, workDate: date, eventAt: result.eventAt }]);
    expect(fixture.state.audit).toMatchObject([{ recordId: result.id, action: type === 'rides_closed' ? 'RECORD_RIDES_CLOSING_TIME' : 'RECORD_MAIN_GATE_CLOSING_TIME' }]);
    expect(fixture.state.queries.filter(query => query.lock === 'update')).toHaveLength(2);
    expect(fixture.state.transactions).toEqual(['begin', 'commit']);
  });

  it('preserves the existing park closing and independently stores ride and main-gate closings', async () => {
    const park = { id: 1, eventType: 'games_closed', eventKey: 'games_closed', workDate: date, costCenterId: 1, eventAt: `${date} 23:00:00` };
    fixture.state.events.push(park);
    closingScope(); await recordTolanClosingTime(closingInput);
    closingScope(); await recordTolanClosingTime({ ...closingInput, type: 'main_gate_closed', time: '02:00' });
    expect(fixture.state.events[0]).toEqual(park);
    expect(fixture.state.events.map(row => row.eventKey)).toEqual(['games_closed', 'rides_closed', 'main_gate_closed']);
    expect(fixture.state.audit.map(row => row.recordId)).toEqual([2, 3]);
  });

  it.each(['supervisor_malqa', 'restaurant_operations', 'admin_affairs', 'accountant', 'guard'])('denies %s before querying additional Tolan closings', async role => {
    await expect(recordTolanClosingTime({ ...closingInput, actorRole: role })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.queries).toEqual([]);
    expect(fixture.state.writes).toEqual([]);
  });

  it('denies a Tolan closing in Malqa even for super admin', async () => {
    fixture.state.queue.push([roleCenters[1].own]);
    await expect(recordTolanClosingTime({ ...closingInput, actorRole: 'super_admin', costCenterId: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fixture.state.writes).toEqual([]);
  });

  it('denies a supervisor without assignment to the Tolan center', async () => {
    fixture.state.queue.push([]);
    await expect(recordTolanClosingTime(closingInput)).rejects.toThrow('ليس لديك صلاحية');
    expect(fixture.state.writes).toEqual([]);
  });

  it('rolls back the closing when audit persistence fails', async () => {
    closingScope(); fixture.state.failAudit = true;
    await expect(recordTolanClosingTime(closingInput)).rejects.toThrow('Synthetic audit');
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
    expect(fixture.state.transactions).toEqual(['begin', 'rollback']);
  });

  it('does not replace an existing closing and maps a concurrent duplicate to CONFLICT', async () => {
    closingScope([{ id: 99 }]);
    await expect(recordTolanClosingTime(closingInput)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.writes).toEqual([]);
    closingScope(); fixture.state.duplicateInsert = true;
    await expect(recordTolanClosingTime(closingInput)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.state.events).toEqual([]);
    expect(fixture.state.audit).toEqual([]);
  });

  it.each(['2026-02-30', '2026-09-15', '2026-12-10'])('refuses invalid or unavailable work date %s before querying', async workDate => {
    await expect(recordTolanClosingTime({ ...closingInput, workDate })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fixture.state.queries).toEqual([]);
  });
});

describe('additional operational times API permissions and validation', () => {
  it.each(['super_admin', 'supervisor_tolan', 'supervisor_malqa', 'restaurant_operations'])('allows %s departure writes with a server-derived actor', async role => {
    await api(role).recordGroupDepartures(request);
    expect(fixture.departures).toHaveBeenCalledWith({ ...request, actorUserId: 7, actorRole: role });
  });

  it.each([null, 'admin_affairs', 'accountant', 'guard', 'live_attendance_viewer'])('blocks %s departure API requests before storage', async role => {
    await expect(api(role).recordGroupDepartures(request)).rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
    expect(fixture.departures).not.toHaveBeenCalled();
  });

  it.each(['super_admin', 'supervisor_tolan'])('allows %s to submit Tolan closing records with a server-derived actor', async role => {
    const closing = { workDate: date, costCenterId: 1, type: 'main_gate_closed' as const, time: '23:00' };
    await api(role).recordTolanClosingTime(closing);
    expect(fixture.closing).toHaveBeenCalledWith({ ...closing, actorUserId: 7, actorRole: role });
  });

  it.each([null, 'supervisor_malqa', 'restaurant_operations', 'admin_affairs', 'accountant', 'guard', 'live_attendance_viewer'])('blocks %s Tolan closing API requests before storage', async role => {
    await expect(api(role).recordTolanClosingTime({ workDate: date, costCenterId: 1, type: 'rides_closed', time: '23:00' }))
      .rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
    expect(fixture.closing).not.toHaveBeenCalled();
  });

  it.each([{ ...request, actorRole: 'super_admin' }, { ...request, groupIds: [11, 11] },
    { ...request, exceptions: [{ groupId: 99, time: '12:00' }] }, { ...request, time: '24:00' }])('rejects malformed or spoofed departure request %j', async invalid => {
    await expect(api('super_admin').recordGroupDepartures(invalid as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fixture.departures).not.toHaveBeenCalled();
  });

  it.each([
    { workDate: date, costCenterId: 1, type: 'games_closed', time: '23:00' },
    { workDate: date, costCenterId: 1, type: 'rides_closed', time: '24:00' },
    { workDate: date, costCenterId: 1, type: 'rides_closed', time: '23:00', actorUserId: 99 },
  ])('rejects a malformed or spoofed Tolan closing request %j', async invalid => {
    await expect(api('super_admin').recordTolanClosingTime(invalid as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fixture.closing).not.toHaveBeenCalled();
  });
});
