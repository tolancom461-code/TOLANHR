import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  groupEventsByWorkDate: vi.fn(),
  getAttendanceWorkerOptions: vi.fn(async () => []),
  getTodayAttendanceWithPagination: vi.fn(async () => ({ data: [], total: 0, totalPages: 1 })),
  getTodayAttendance: vi.fn(async () => []),
  getAttendancePeriodLog: vi.fn(async () => ({ workers: [] })),
  getAttendanceStats: vi.fn(async () => ({})),
  getAllGroups: vi.fn(async () => []),
  getGroupById: vi.fn(async () => ({ name: 'المجموعة' })),
  getAttendanceEventById: vi.fn(),
  getWorkerById: vi.fn(),
  checkPayrollBatchForDate: vi.fn(),
  updateAttendanceEvent: vi.fn(),
  logAudit: vi.fn(),
  generateAttendanceLogExcel: vi.fn(async () => Buffer.from('day')),
  generatePeriodAttendanceExcel: vi.fn(async () => Buffer.from('period')),
}));

vi.mock('../db', () => ({ ...mocks }));
vi.mock('../db/connection', () => ({
  getDb: mocks.getDb,
  getExpandedDateRange: () => ({ startOfDay: new Date('2026-12-06T01:40:00Z'), endOfSearch: new Date('2026-12-08T01:40:00Z') }),
  groupEventsByWorkDate: mocks.groupEventsByWorkDate,
}));
vi.mock('../notifications', () => ({ sendNotification: vi.fn(), sendNotificationToRoles: vi.fn(), notifyStageAndAdmins: vi.fn(), ADMIN_OWNER_ROLES: [] }));
vi.mock('../db/daily-finance', () => ({ processAttendanceToFinance: vi.fn() }));
vi.mock('../analytics', () => ({}));
vi.mock('../excel-export', () => ({ generateAttendanceLogExcel: mocks.generateAttendanceLogExcel, generatePeriodAttendanceExcel: mocks.generatePeriodAttendanceExcel }));

import { attendanceRouter } from '../routers/attendance';
import {
  getAttendanceWorkerOptions,
  getTodayAttendanceWithPagination,
  getTodayAttendance,
  getAttendancePeriodLog,
  getAttendanceStats,
} from '../db/attendance';
import { workers, attendanceEvents } from '../../drizzle/schema';

const date = '2026-12-06';
const workerRows = [
  { id: 1, fullName: 'عامل أول', code: '101', groupId: 10, status: 'active' },
  { id: 2, fullName: 'عامل ثان', code: '102', groupId: 10, status: 'active' },
  { id: 3, fullName: 'عامل ثالث', code: '201', groupId: 20, status: 'active' },
  { id: 4, fullName: 'عامل مؤرشف', code: '202', groupId: 20, status: 'archived' },
];
const events = workerRows.map(worker => ({
  id: worker.id, workerId: worker.id, workerName: worker.fullName, workerCode: worker.code,
  groupId: worker.groupId, eventType: 'check_in', eventTime: new Date(`${date}T10:00:00Z`), method: 'qr',
}));

// Execute the generated worker/group predicates against small synthetic rows.
// This catches filtering after pagination or lost AND conditions without a live database.
function database() {
  const dialect = new MySqlDialect();
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    select: vi.fn((projection?: Record<string, unknown>) => {
      let table: unknown;
      let predicate: ReturnType<MySqlDialect['sqlToQuery']> | undefined;
      const rows = () => {
        let data: any[] = table === workers ? workerRows : events;
        if (predicate) {
          const text = predicate.sql;
          for (const match of text.matchAll(/`(?:workers|attendance_events)`\.`(id|worker_id|group_id|status)`\s*(= \?|in \(([^)]*)\))/g)) {
            const start = (text.slice(0, match.index).match(/\?/g) ?? []).length;
            const count = (match[2].match(/\?/g) ?? []).length;
            const values = predicate.params.slice(start, start + count);
            const field = ({ id: 'id', worker_id: 'workerId', group_id: 'groupId', status: 'status' } as const)[match[1] as 'id' | 'worker_id' | 'group_id' | 'status'];
            data = data.filter(row => values.includes(row[field]));
          }
        }
        if (projection && table === workers) return data.map(row => Object.fromEntries(Object.keys(projection).map(key => [key, row[key]])));
        return data;
      };
      const query = {
        from: (value: unknown) => { table = value; return query; },
        innerJoin: () => query,
        where: (value: Parameters<MySqlDialect['sqlToQuery']>[0]) => {
          predicate = dialect.sqlToQuery(value);
          queries.push(predicate);
          return query;
        },
        orderBy: () => Promise.resolve(rows()),
        then: (resolve: (value: any[]) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(rows()).then(resolve, reject),
      };
      return query;
    }),
  };
  mocks.getDb.mockResolvedValue(db);
  return { db, queries };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.groupEventsByWorkDate.mockImplementation((events: any[]) => ({
    '2026-12-06': Object.fromEntries(events.map(event => [event.workerId, { checkIn: event, checkOut: null, sessions: [] }])),
  }));
});

describe('attendance worker filter queries', () => {
  it('returns only minimal worker options in the selected groups, including archived names', async () => {
    const { db } = database();
    expect(await getAttendanceWorkerOptions([20])).toEqual([
      { id: 3, fullName: 'عامل ثالث', code: '201', groupId: 20 },
      { id: 4, fullName: 'عامل مؤرشف', code: '202', groupId: 20 },
    ]);
    const calls = db.select.mock.calls.length;
    expect(await getAttendanceWorkerOptions([])).toEqual([]);
    expect(db.select).toHaveBeenCalledTimes(calls);
  });

  it('filters before pagination and counts, while omission preserves the complete result', async () => {
    database();
    const all = await getTodayAttendanceWithPagination(undefined, date, 1, 1);
    expect(all.total).toBe(4);
    expect(all.totalPages).toBe(2);
    const chosen = await getTodayAttendanceWithPagination([20], date, 1, 1, 3);
    expect(chosen.total).toBe(1);
    expect(chosen.totalPages).toBe(1);
    expect(chosen.data.map(record => record.workerId)).toEqual([3]);
    expect((await getTodayAttendanceWithPagination([10], date, 1, 20, 3)).total).toBe(0);
  });

  it('applies the same worker/group intersection to export reads and period reads', async () => {
    database();
    expect((await getTodayAttendance([20], date, 3)).map(row => row.workerId)).toEqual([3]);
    expect(await getTodayAttendance([10], date, 3)).toEqual([]);
    expect((await getAttendancePeriodLog(date, date, [20], 3)).workers.map(row => row.workerId)).toEqual([3]);
    expect((await getAttendancePeriodLog(date, date, [10], 3)).workers).toEqual([]);
    expect((await getAttendancePeriodLog(date, date, [20], 4)).workers).toEqual([]);
  });

  it('keeps statistics within the selected worker and group', async () => {
    database();
    const start = new Date(`${date}T00:00:00+03:00`);
    const end = new Date('2026-12-07T00:00:00+03:00');
    expect(await getAttendanceStats(start, end, [10], 2)).toMatchObject({ totalWorkers: 1, presentToday: 1, absentToday: 0 });
    expect(await getAttendanceStats(start, end, [20], 2)).toMatchObject({ totalWorkers: 0, presentToday: 0, absentToday: 0 });
    expect(await getAttendanceStats(start, end, [10])).toMatchObject({ totalWorkers: 2, presentToday: 2, absentToday: 0 });
  });

  it('preserves movement IDs in their own work date and session for period editing', async () => {
    database();
    const movement = (id: number, eventTime: string) => ({ id, eventTime, method: 'qr' });
    const firstIn = movement(101, '2026-12-03T16:30:00+03:00');
    const firstOut = movement(102, '2026-12-04T01:09:00+03:00');
    const secondIn = movement(103, '2026-12-04T16:30:00+03:00');
    const laterIn = movement(104, '2026-12-04T20:00:00+03:00');
    const laterOut = movement(105, '2026-12-04T21:00:00+03:00');
    mocks.groupEventsByWorkDate.mockReturnValueOnce({
      '2026-12-04': { 1: { sessions: [{ checkIn: secondIn, checkOut: null }, { checkIn: laterIn, checkOut: laterOut }] } },
      '2026-12-03': { 1: { sessions: [{ checkIn: firstIn, checkOut: firstOut }] } },
      '2026-12-05': { 1: { sessions: [{ checkIn: movement(999, '2026-12-05T16:00:00+03:00'), checkOut: null }] } },
    });

    const result = await getAttendancePeriodLog('2026-12-03', '2026-12-04', [10], 1);
    expect(result.workers).toHaveLength(1);
    expect(result.workers[0]).toMatchObject({
      workerId: 1, totalDays: 2, totalMinutes: 579,
      days: [
        { workDate: '2026-12-03', workDayStart: '2026-12-03T01:40:00.000Z', dayMinutes: 519, sessions: [{ checkIn: firstIn, checkOut: firstOut }] },
        { workDate: '2026-12-04', workDayStart: '2026-12-04T01:40:00.000Z', dayMinutes: 60, sessions: [{ checkIn: secondIn, checkOut: null }, { checkIn: laterIn, checkOut: laterOut }] },
      ],
    });
  });
});

const caller = (role: string | null = 'super_admin') => attendanceRouter.createCaller({ user: role ? { id: 7, role } : null } as never);

describe('attendance worker filter API', () => {
  it('requires an attendance-viewing role and a selected group for options', async () => {
    for (const role of ['admin_affairs', 'accountant', 'auditor', 'finance_manager', 'super_admin']) {
      await caller(role).workerOptions({ groupIds: [10, 20] });
    }
    expect(mocks.getAttendanceWorkerOptions).toHaveBeenCalledWith([10, 20]);
    for (const role of [null, 'guard', 'data_entry', 'unknown']) {
      await expect(caller(role).workerOptions({ groupIds: [10] })).rejects.toMatchObject({ code: role === null ? 'UNAUTHORIZED' : 'FORBIDDEN' });
    }
    await expect(caller().workerOptions({ groupIds: [] })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller().workerOptions({ groupIds: [0] })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('forwards workerId to daily pagination, period, statistics and both export readers', async () => {
    const api = caller();
    await api.todayLogWithPagination({ groupIds: [20], date, workerId: 3, page: 2, limit: 5 });
    expect(mocks.getTodayAttendanceWithPagination).toHaveBeenCalledWith([20], date, 2, 5, 3);
    await api.periodLog({ groupIds: [20], startDate: date, endDate: date, workerId: 3 });
    expect(mocks.getAttendancePeriodLog).toHaveBeenCalledWith(date, date, [20], 3);
    await api.stats({ groupIds: [20], date, workerId: 3 });
    expect(mocks.getAttendanceStats).toHaveBeenCalledWith(expect.any(Date), expect.any(Date), [20], 3);
    await api.exportToExcel({ groupIds: [20], date, workerId: 3 });
    expect(mocks.getTodayAttendance).toHaveBeenCalledWith([20], date, 3);
    await api.exportPeriodToExcel({ groupIds: [20], startDate: date, endDate: date, workerId: 3 });
    expect(mocks.getAttendancePeriodLog).toHaveBeenLastCalledWith(date, date, [20], 3);
  });

  it('preserves calls without a worker filter and rejects invalid worker IDs', async () => {
    const api = caller();
    await api.todayLogWithPagination({ groupId: 10, date });
    expect(mocks.getTodayAttendanceWithPagination).toHaveBeenCalledWith(10, date, 1, 20, undefined);
    await expect(api.todayLogWithPagination({ date, workerId: -1 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.periodLog({ startDate: date, endDate: date, workerId: 1.5 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.stats({ date, workerId: 0 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('attendance edit work-date lock', () => {
  beforeEach(() => {
    mocks.getWorkerById.mockResolvedValue({ id: 1, groupId: 10, fullName: 'عامل أول' });
    mocks.updateAttendanceEvent.mockResolvedValue({ success: true });
    mocks.logAudit.mockResolvedValue(undefined);
  });

  it.each(['2026-12-04T01:09:00+03:00', '2026-12-04 01:09:00'])(
    'edits an overnight event in its open work day despite a locked following calendar day (%s)',
    async eventTime => {
      mocks.getAttendanceEventById.mockResolvedValue({ id: 102, workerId: 1, eventTime });
      mocks.checkPayrollBatchForDate.mockImplementation(async (day: string) => (
        day === '2026-12-04' ? { batchCode: 'B-4' } : undefined
      ));

      await expect(caller().updateEvent({ eventId: 102, newTime: '2026-12-03T22:15:00Z' }))
        .resolves.toEqual({ success: true });
      expect(mocks.checkPayrollBatchForDate).toHaveBeenCalledWith('2026-12-03', 10);
      expect(mocks.updateAttendanceEvent).toHaveBeenCalledWith(102, '2026-12-03T22:15:00Z', '', 7);
    },
  );

  it('blocks an overnight event when its own work day is covered by a batch', async () => {
    mocks.getAttendanceEventById.mockResolvedValue({ id: 102, workerId: 1, eventTime: '2026-12-04T01:09:00+03:00' });
    mocks.checkPayrollBatchForDate.mockImplementation(async (day: string) => (
      day === '2026-12-03' ? { batchCode: 'B-3' } : undefined
    ));

    await expect(caller().updateEvent({ eventId: 102, newTime: '2026-12-03T22:15:00Z' })).rejects.toThrow('B-3');
    expect(mocks.checkPayrollBatchForDate).toHaveBeenCalledWith('2026-12-03', 10);
    expect(mocks.updateAttendanceEvent).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  it('checks the new work day at the 04:40 boundary', async () => {
    mocks.getAttendanceEventById.mockResolvedValue({ id: 103, workerId: 1, eventTime: '2026-12-04T04:40:00+03:00' });
    mocks.checkPayrollBatchForDate.mockResolvedValue(undefined);

    await caller().updateEvent({ eventId: 103, newTime: '2026-12-04T02:00:00Z' });
    expect(mocks.checkPayrollBatchForDate).toHaveBeenCalledWith('2026-12-04', 10);
  });
});
