import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { createMysqlLiveAttendanceStore, readPresentWorkerIds } from '../live-attendance/mysql-store';

vi.mock('../db', () => ({ getDb: vi.fn() }));
vi.mock('../attendance-source-inbox/mysql-store', () => ({
  createMysqlAttendanceSourceInboxStore: () => ({ assertReady: vi.fn(async () => {}) }),
}));

describe('live attendance workday source query', () => {
  it('returns each resolved worker once for the operational summary without reading wages', async () => {
    vi.stubEnv('ATTENDANCE_SOURCE_DB_CONFIRMED_NAME', 'test_attendance');
    vi.stubEnv('BIOMETRIC_SOURCE_STREAM_ID', undefined);
    const connection = {
      query: vi.fn(async () => [[{ db: 'test_attendance', directory: 1 }]]),
      execute: vi.fn(async () => [[12, 12, null, 13, 12].map(resolved_worker_id => ({ resolved_worker_id }))]),
      release: vi.fn(),
    };
    try {
      const pool = { getConnection: async () => connection } as unknown as Pool;
      expect(await readPresentWorkerIds(pool, '2026-12-03')).toEqual([12, 13]);
      expect(connection.execute).toHaveBeenCalledOnce();
      expect(connection.execute).toHaveBeenCalledWith(expect.stringContaining('attendance_biometric_worker_links'),
        [null, '2026-12-03 01:40:00.000000', '2026-12-04 01:40:00.000000']);
      expect(connection.release).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['2026-12-03', '2026-12-03 01:40:00.000000', '2026-12-04 01:40:00.000000'],
    ['2026-09-15', '2026-09-15 02:00:00.000000', '2026-09-16 02:00:00.000000'],
    ['2026-09-16', '2026-09-16 02:00:00.000000', '2026-09-17 01:40:00.000000'],
  ])('queries source UTC timestamps for work date %s', async (date, lower, upper) => {
    const connection = {
      query: vi.fn(async (sql: string) => sql === 'SELECT DATABASE() AS database_name'
        ? [[{ database_name: 'test_attendance' }]] : [[]]),
      execute: vi.fn(async () => [[]]),
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(),
    };
    const pool = { getConnection: vi.fn(async () => connection) } as unknown as Pool;
    const store = createMysqlLiveAttendanceStore(pool, 'test_attendance', null);
    await store.read(date);
    expect(connection.execute).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM attendance_source_events WHERE event_time_utc>=? AND event_time_utc<?'),
      [null, lower, upper],
    );
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });
});
