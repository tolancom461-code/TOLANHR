export const GUARD_ATTENDANCE_PATH = '/attendance';
export const GUARD_WORKERS_PATH = '/workers';
export const GUARD_IDLE_MS = 90_000;

/** Existing self-profile remains available; administrative worker detail routes do not. */
export function isGuardPageAllowed(path: string): boolean {
  return [GUARD_ATTENDANCE_PATH, GUARD_WORKERS_PATH, '/profile'].includes(path);
}

export function shouldRunGuardIdleReturn(role: string | undefined, path: string): boolean {
  return role === 'guard' && path === GUARD_WORKERS_PATH;
}
