import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startGuardIdleReturn } from '../../client/src/lib/guardIdleReturn';
import { GUARD_IDLE_MS, isGuardPageAllowed, shouldRunGuardIdleReturn } from '../../shared/guard-page-policy';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-13T10:00:00Z')); });
afterEach(() => vi.useRealTimers());

function fixture(now?: () => number) {
  const documentTarget = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const windowTarget = new EventTarget();
  const onIdle = vi.fn();
  const stop = startGuardIdleReturn({ activityTarget: documentTarget as any,
    focusTarget: windowTarget as any, onIdle, now });
  return { documentTarget, windowTarget, onIdle, stop };
}

describe('guard idle return', () => {
  it('returns after 90 idle seconds, not 60 seconds and not before the threshold', () => {
    const f = fixture();
    vi.advanceTimersByTime(60_000);
    expect(f.onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(29_999);
    expect(f.onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.onIdle).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(180_000);
    expect(f.onIdle).toHaveBeenCalledTimes(1);
    f.stop();
  });

  it.each(['pointerdown', 'pointermove', 'keydown', 'input', 'touchstart', 'scroll', 'wheel'])(
    'restarts the full period on document %s, including portalled picker activity', event => {
      const f = fixture();
      vi.advanceTimersByTime(80_000);
      f.documentTarget.dispatchEvent(new Event(event));
      vi.advanceTimersByTime(89_999);
      expect(f.onIdle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(f.onIdle).toHaveBeenCalledTimes(1);
      f.stop();
    },
  );

  it('checks elapsed wall-clock time on focus after background timer throttling', () => {
    let clock = 0;
    const f = fixture(() => clock);
    clock = GUARD_IDLE_MS + 10_000;
    f.windowTarget.dispatchEvent(new Event('focus'));
    expect(f.onIdle).toHaveBeenCalledTimes(1);
    f.stop();
  });

  it('does not let the first activity after a long background idle renew an expired deadline', () => {
    let clock = 0;
    const f = fixture(() => clock);
    clock = GUARD_IDLE_MS + 1;
    f.documentTarget.dispatchEvent(new Event('pointerdown'));
    expect(f.onIdle).toHaveBeenCalledTimes(1);
    f.stop();
  });

  it('cleans up timers and listeners when leaving the worker page or changing roles', () => {
    const f = fixture();
    f.stop();
    vi.advanceTimersByTime(180_000);
    f.documentTarget.dispatchEvent(new Event('input'));
    f.windowTarget.dispatchEvent(new Event('focus'));
    expect(f.onIdle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the original deadline on visible state and does not treat focus as activity', () => {
    const f = fixture();
    vi.advanceTimersByTime(80_000);
    f.windowTarget.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(10_000);
    expect(f.onIdle).toHaveBeenCalledTimes(1);
    f.stop();
  });

  it('runs only for the guard worker page and preserves attendance/profile access', () => {
    expect(shouldRunGuardIdleReturn('guard', '/workers')).toBe(true);
    for (const role of ['super_admin', 'admin_affairs', 'data_entry', undefined]) {
      expect(shouldRunGuardIdleReturn(role, '/workers')).toBe(false);
    }
    for (const path of ['/attendance', '/profile', '/workers/7', '/dashboard']) {
      expect(shouldRunGuardIdleReturn('guard', path)).toBe(false);
    }
    for (const path of ['/attendance', '/workers', '/profile']) expect(isGuardPageAllowed(path)).toBe(true);
    for (const path of ['/', '/home', '/users', '/workers/7', '/workers/7/card', '/payroll/batches']) {
      expect(isGuardPageAllowed(path)).toBe(false);
    }
  });
});
