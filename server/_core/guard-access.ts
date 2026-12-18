import type { Request, RequestHandler } from 'express';

const GUARD_PROCEDURES = new Set([
  'auth.me', 'auth.logout',
  'profile.update', 'profile.changePassword',
  'attendance.getWorkerFromQR', 'attendance.confirmAttendance', 'attendance.stats',
  'attendance.scannerPresent',
  'groups.list',
  'operationalDashboard.getPresentWorkers',
  'operationalDashboard.getAbsentWorkers',
  'operationalDashboard.getLateWorkers',
  'workers.guardLookup', 'workers.sourceBiometricMode',
  'workers.sourceBiometricUsers', 'workers.sourceBiometricWorkerLinks',
  'workers.setSourceBiometricLink',
  // Preserve the existing guard account's own notifications and subscription.
  'notifications.list', 'notifications.unreadCount',
  'notifications.markAsRead', 'notifications.markAllAsRead',
  'notifications.getVapidPublicKey', 'notifications.savePushSubscription',
]);

export function isGuardProcedureAllowed(role: string | undefined, path: string): boolean {
  return role !== 'guard' || GUARD_PROCEDURES.has(path);
}

export function createGuardHttpGuard(
  authenticate: (request: Request) => Promise<{ role: string } | null>,
): RequestHandler {
  return async (req, res, next) => {
    if (req.path === '/trpc' || req.path.startsWith('/trpc/')) return next();
    if (req.method === 'GET' && req.path === '/csrf-token') return next();
    let user: { role: string } | null = null;
    try { user = await authenticate(req); } catch { /* Route authentication handles anonymous requests. */ }
    if (user?.role === 'guard') {
      res.status(403).json({ error: 'FORBIDDEN', message: 'هذا الإجراء غير متاح لحساب الحارس.' });
      return;
    }
    next();
  };
}
