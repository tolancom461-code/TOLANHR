import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { getGuardWorkerByCode } from '../db/workers';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../db/connection', () => ({ getDb: mocks.getDb }));
beforeEach(() => vi.clearAllMocks());

function database(rows: unknown[]) {
  const query = { from: vi.fn(), leftJoin: vi.fn(), where: vi.fn(), limit: vi.fn(async () => rows) };
  query.from.mockReturnValue(query); query.leftJoin.mockReturnValue(query); query.where.mockReturnValue(query);
  const select = vi.fn(() => query);
  mocks.getDb.mockResolvedValue({ select });
  return { query, select };
}

describe('projected exact SQL guard lookup', () => {
  it('uses binary equality, binds code literally, projects only safe fields and caps at two to detect duplicates', async () => {
    const lab = database([]);
    await expect(getGuardWorkerByCode('WRK001')).resolves.toBeNull();
    expect(Object.keys(lab.select.mock.calls[0][0])).toEqual(['id', 'code', 'fullName', 'photoUrl', 'groupName', 'status', 'biometricPersonCode']);
    const sql = new MySqlDialect().sqlToQuery(lab.query.where.mock.calls[0][0]);
    expect(sql.sql).toMatch(/^BINARY .* = BINARY \?$/);
    expect(sql.sql).not.toMatch(/LIKE/);
    expect(sql.params).toEqual(['WRK001']);
    expect(lab.query.limit).toHaveBeenCalledWith(2);
  });
  it('fails closed for ambiguous codes and missing database access', async () => {
    database([{ id: 1 }, { id: 2 }]);
    await expect(getGuardWorkerByCode('WRK001')).rejects.toThrow('GUARD_WORKER_CODE_AMBIGUOUS');
    mocks.getDb.mockResolvedValueOnce(null);
    await expect(getGuardWorkerByCode('WRK001')).rejects.toThrow('GUARD_WORKER_LOOKUP_UNAVAILABLE');
  });
});
