import { describe, expect, it, vi } from 'vitest';
import { scannerTimelines, newestFirst } from '../live-attendance/scanner-present';
import { liveMovementSql } from '../live-attendance/mysql-store';

vi.mock('../db/connection', () => ({ getDb: vi.fn() }));
vi.mock('../attendance-logic', () => ({ getAdministrativeWorkDate: vi.fn() }));

function punch(time: string, workerId = 187) {
  return { time: '2026-12-18T' + time + 'Z', workerId, type: 'check_in' as const,
    source: 'biometric' as const, approved: true };
}

describe('scanner display only', () => {
  it('moves a worker to the top on checkout, ignoring hidden repeats by other workers', () => {
    const timelines = scannerTimelines([
      punch('10:00:00.000000', 2), punch('10:00:45.000000', 1),
      { ...punch('10:01:00.000000', 2), type: 'check_out' }, punch('10:01:01.000000', 1),
    ]);
    expect(newestFirst([{ workerId: 1 }, { workerId: 2 }], timelines).map(w => w.workerId)).toEqual([2, 1]);
  });
  it('keeps the first checkout and a rejected punch 166 seconds later under one worker', () => {
    const result = scannerTimelines([
      { ...punch('11:39:20.000000'), type: 'check_out' },
      { ...punch('11:42:06.000000'), approved: false },
      punch('13:24:11.000000'),
    ]);
    expect(result.size).toBe(1);
    expect(result.get(187)?.map(p => [p.type, p.approved])).toEqual([
      ['check_out', true], ['check_in', false], ['check_in', true],
    ]);
  });

  it('counts from the last displayed movement per worker across both sources', () => {
    const result = scannerTimelines([
      punch('10:00:00.000001'), punch('10:00:20.000001'),
      { ...punch('10:00:21.000000', 127), type: 'check_out' },
      punch('10:00:40.000001'), punch('10:00:50.000000'),
      { ...punch('10:00:50.000001'), source: 'qr' },
      punch('10:01:39.999999'), punch('10:01:40.000001'),
      punch('10:01:41.000001', 0),
    ]);
    expect(result.size).toBe(2);
    expect(result.get(127)?.map(p => p.type)).toEqual(['check_out']);
    expect(result.get(187)?.map(p => p.source)).toEqual(['biometric', 'qr', 'biometric']);
    expect(result.get(187)?.[1].time).toBe('2026-12-18T10:00:50.000001Z');
  });

  it('reads the approval flag without filtering out rejected movements', () => {
    const sql = liveMovementSql(true, true);
    expect(sql).toContain("s.status='accepted' AS approved");
    expect(sql).toContain('event_time_utc>=? AND event_time_utc<?)');
    expect(sql).toContain('ORDER BY s.event_time_utc,s.id');
    expect(liveMovementSql(true)).not.toContain('AS approved');
  });
});
