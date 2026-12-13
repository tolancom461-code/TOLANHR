import { GUARD_IDLE_MS } from '@shared/guard-page-policy';

type IdleReturnOptions = {
  activityTarget: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  focusTarget: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  onIdle: () => void;
  now?: () => number;
};

/** Document capture includes inputs/selects and Radix dialogs portalled outside the page. */
export function startGuardIdleReturn({ activityTarget, focusTarget, onIdle, now = Date.now }: IdleReturnOptions): () => void {
  const events = ['pointerdown', 'pointermove', 'keydown', 'input', 'touchstart', 'scroll', 'wheel'];
  let lastActivity = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const clear = () => { if (timer !== undefined) clearTimeout(timer); };
  const check = () => {
    if (stopped) return;
    clear();
    const remaining = GUARD_IDLE_MS - (now() - lastActivity);
    if (remaining <= 0) {
      stopped = true;
      onIdle();
    } else {
      timer = setTimeout(check, remaining);
    }
  };
  const activity = () => {
    if (stopped) return;
    // A throttled background tab may deliver its activity before the old timer.
    if (now() - lastActivity >= GUARD_IDLE_MS) { check(); return; }
    lastActivity = now();
  };
  const visibility = () => { if (activityTarget.visibilityState !== 'hidden') check(); };
  for (const event of events) activityTarget.addEventListener(event, activity, { capture: true, passive: true });
  activityTarget.addEventListener('visibilitychange', visibility);
  focusTarget.addEventListener('focus', check);
  timer = setTimeout(check, GUARD_IDLE_MS);
  return () => {
    stopped = true;
    clear();
    for (const event of events) activityTarget.removeEventListener(event, activity, true);
    activityTarget.removeEventListener('visibilitychange', visibility);
    focusTarget.removeEventListener('focus', check);
  };
}
