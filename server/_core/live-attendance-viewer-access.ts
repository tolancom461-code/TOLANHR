import type { Request, RequestHandler } from 'express';

const VIEWER_PROCEDURES = new Set([
  'auth.me',
  'auth.logout',
  'liveAttendance.report',
  'liveAttendance.saveWorkerRate',
]);

/** Apply to the full tRPC path, including public procedures and batched calls. */
export function isLiveAttendanceViewerProcedureAllowed(role: string | undefined, path: string): boolean {
  return role !== 'live_attendance_viewer' || VIEWER_PROCEDURES.has(path);
}

/** Non-tRPC API routes are denied for this role unless required by its session. */
export function createLiveAttendanceViewerHttpGuard(
  authenticate: (request: Request) => Promise<{ role: string } | null>,
): RequestHandler {
  return async (req, res, next) => {
    // tRPC authenticates once in createContext and checks each procedure separately.
    if (req.path === '/trpc' || req.path.startsWith('/trpc/')) return next();
    if (req.method === 'GET' && req.path === '/csrf-token') return next();

    let user: { role: string } | null = null;
    try {
      user = await authenticate(req);
    } catch {
      // Keep anonymous/public HTTP behavior unchanged; route-specific auth still applies.
    }
    if (user?.role === 'live_attendance_viewer') {
      res.status(403).json({ error: 'FORBIDDEN', message: 'صلاحية هذا الحساب تقتصر على تقرير الحضور المباشر.' });
      return;
    }
    next();
  };
}
