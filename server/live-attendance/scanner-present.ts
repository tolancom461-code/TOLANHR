import { and, eq, inArray } from 'drizzle-orm';
import { workers } from '../../drizzle/schema';
import { getAdministrativeWorkDate } from '../attendance-logic';
import type { MovementType, SourceSystem } from '../attendance-source-inbox/types';
import { getDb } from '../db/connection';
import { readMovementRows } from './mysql-store';

type Punch = { time: string; type: MovementType; source: SourceSystem; approved: boolean };

// The SQL orders by UTC time, then receipt ID. Never advance the window for a hidden punch.
export function scannerTimelines(rows: (Punch & { workerId: number })[]) {
  const timelines = new Map<number, Punch[]>();
  const lastShown = new Map<number, number>();
  for (const { workerId, ...punch } of rows) {
    if (!workerId) continue;
    // Preserve the last three fractional digits of MySQL DATETIME(6).
    const micros = Date.parse(punch.time) * 1000 + Number(punch.time.slice(-4, -1));
    if (micros - (lastShown.get(workerId) ?? -Infinity) < 50_000_000) continue;
    lastShown.set(workerId, micros);
    const list = timelines.get(workerId) ?? [];
    list.push(punch);
    timelines.set(workerId, list);
  }
  return timelines;
}

export function newestFirst<T extends { workerId: number }>(people: T[], timelines: Map<number, Punch[]>) {
  return people.map(person => ({ ...person, movements: timelines.get(person.workerId)! }))
    .sort((a, b) => {
      const first = a.movements[a.movements.length - 1].time;
      const second = b.movements[b.movements.length - 1].time;
      return first === second ? 0 : first > second ? -1 : 1;
    });
}

export async function scannerPresent() {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const day = getAdministrativeWorkDate(new Date());
  const rows = await readMovementRows(db.$client.promise(), day, true);
  const timelines = scannerTimelines(rows.map(row => ({
    workerId: Number(row.resolved_worker_id), time: row.event_iso, type: row.event_type,
    source: row.source, approved: Number(row.approved) === 1,
  })));
  if (!timelines.size) return [];
  const people = await db.select({
    workerId: workers.id, workerName: workers.fullName, workerCode: workers.code, groupId: workers.groupId,
  }).from(workers).where(and(eq(workers.status, 'active'), inArray(workers.id, Array.from(timelines.keys()))))
    .orderBy(workers.fullName, workers.id);
  return newestFirst(people, timelines);
}
