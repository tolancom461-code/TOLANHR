import { describe, expect, it } from 'vitest';
import { getGroupCallRoleCenter, isGroupCallCenterAllowed } from '../../shared/groupCallCenterScope';

describe('group call center scope', () => {
  it('binds each dedicated operations role to its own center', () => {
    expect(getGroupCallRoleCenter('supervisor_tolan')).toBe('tolan');
    expect(getGroupCallRoleCenter('supervisor_malqa')).toBe('malqa');
  });

  it.each([
    ['supervisor_tolan', 'CC01', true],
    ['supervisor_tolan', 'CC06', false],
    ['supervisor_malqa', 'CC01', false],
    ['supervisor_malqa', 'CC06', true],
  ])('restricts %s for center code %s', (role, code, allowed) => {
    expect(isGroupCallCenterAllowed(String(role), { code: String(code), name: 'اسم المركز' })).toBe(allowed);
  });

  it.each([
    ['supervisor_tolan', ' cc01 ', 'الملقا', true],
    ['supervisor_tolan', 'cc06', 'تولان', false],
    ['supervisor_malqa', 'CC01', 'الملقا', false],
    ['supervisor_malqa', ' CC06 ', 'تولان', true],
    ['supervisor_tolan', 'CC01', 'تولان والملقا', true],
    ['supervisor_malqa', 'CC06', 'تولان والملقا', true],
  ])('uses a recognized normalized code before a conflicting name for %s (%s)', (role, code, name, allowed) => {
    expect(isGroupCallCenterAllowed(String(role), { code: String(code), name: String(name) })).toBe(allowed);
  });

  it.each([
    ['supervisor_tolan', { name: 'مركز تولان' }, true],
    ['supervisor_malqa', { name: 'مركز تولان' }, false],
    ['supervisor_malqa', { code: 'legacy', name: 'مركز الملقا' }, true],
    ['supervisor_tolan', { code: 'legacy', name: 'مركز الملقا' }, false],
    ['supervisor_tolan', { code: null, name: 'تولان' }, true],
    ['supervisor_malqa', { code: '', name: 'الملقا' }, true],
  ])('supports unambiguous legacy center names for %s', (role, center, allowed) => {
    expect(isGroupCallCenterAllowed(String(role), center as { code?: string | null; name?: string | null })).toBe(allowed);
  });

  it.each(['supervisor_tolan', 'supervisor_malqa'])('denies unknown and ambiguous centers for %s', role => {
    for (const center of [
      {}, { code: 'CC99' }, { code: 'CC99', name: 'مركز آخر' },
      { code: null, name: null }, { name: 'تولان والملقا' },
      { code: 'legacy', name: 'الملقا - تولان' },
    ]) {
      expect(isGroupCallCenterAllowed(role, center)).toBe(false);
    }
  });

  it.each(['super_admin', 'admin_affairs', 'restaurant_operations', 'accountant', 'live_attendance_viewer', 'unknown'])
    ('does not change the existing center authorization of other role %s', role => {
      expect(getGroupCallRoleCenter(role)).toBeNull();
      for (const center of [{ code: 'CC01' }, { code: 'CC06' }, { code: 'CC99', name: 'مركز آخر' }, {}]) {
        expect(isGroupCallCenterAllowed(role, center)).toBe(true);
      }
    });
});
