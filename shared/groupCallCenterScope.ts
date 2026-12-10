export type GroupCallRoleCenter = 'tolan' | 'malqa';

export function getGroupCallRoleCenter(role: string): GroupCallRoleCenter | null {
  if (role === 'supervisor_tolan') return 'tolan';
  if (role === 'supervisor_malqa') return 'malqa';
  return null;
}

/** This restriction supplements the user's assigned center and group scope. */
export function isGroupCallCenterAllowed(role: string, center: { code?: string | null; name?: string | null }): boolean {
  const requiredCenter = getGroupCallRoleCenter(role);
  if (!requiredCenter) return true;
  const code = String(center.code || '').trim().toUpperCase();
  if (code === 'CC01') return requiredCenter === 'tolan';
  if (code === 'CC06') return requiredCenter === 'malqa';
  const name = String(center.name || '');
  const isTolan = name.includes('تولان');
  const isMalqa = name.includes('الملقا');
  if (isTolan === isMalqa) return false;
  return requiredCenter === (isTolan ? 'tolan' : 'malqa');
}
