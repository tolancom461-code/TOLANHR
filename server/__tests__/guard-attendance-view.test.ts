import { describe, expect, it } from 'vitest';
import { projectGuardAttendanceEvent, projectGuardAttendanceWorker, projectGuardGroup } from '../guard-attendance-view';

describe('guard attendance response projection', () => {
  it('preserves scanner identity fields without exposing pay, credential or future private fields', () => {
    const worker = { id: 7, code: '407', fullName: 'عامل اختبار', nationalId: 'test-id',
      photoUrl: null, status: 'active', groupId: 2, groupName: 'مجموعة اختبار', jobTitle: 'عامل',
      dailyRate: '120', qrToken: 'secret-token', manualCode: 'secret-code', privateFutureField: 'private' };
    expect(projectGuardAttendanceWorker(worker)).toEqual({ id: 7, code: '407', fullName: 'عامل اختبار',
      nationalId: 'test-id', photoUrl: null, status: 'active', groupId: 2, groupName: 'مجموعة اختبار', jobTitle: 'عامل' });
    expect(worker.qrToken).toBe('secret-token');
  });
  it('returns scanner times and group labels without financial or administrative metadata', () => {
    expect(projectGuardAttendanceEvent({ eventType: 'check_in', eventTime: '2026-12-13T15:00:00Z',
      note: 'private', ipAddress: 'private', verifiedBy: 99 })).toEqual({ eventType: 'check_in', eventTime: '2026-12-13T15:00:00Z' });
    expect(projectGuardGroup({ id: 2, name: 'مجموعة اختبار', dailyRate: '120', latePenaltyRate: '2' }))
      .toEqual({ id: 2, name: 'مجموعة اختبار' });
  });
});
