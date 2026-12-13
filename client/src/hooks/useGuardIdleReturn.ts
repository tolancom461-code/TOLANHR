import { useEffect } from 'react';
import { useLocation } from 'wouter';
import { startGuardIdleReturn } from '@/lib/guardIdleReturn';
import { GUARD_ATTENDANCE_PATH, shouldRunGuardIdleReturn } from '@shared/guard-page-policy';

export function useGuardIdleReturn(role: string | undefined, path: string): void {
  const [, navigate] = useLocation();
  useEffect(() => {
    if (!shouldRunGuardIdleReturn(role, path)) return;
    return startGuardIdleReturn({ activityTarget: document, focusTarget: window,
      onIdle: () => navigate(GUARD_ATTENDANCE_PATH, { replace: true }) });
  }, [role, path, navigate]);
}
