import type { RequestHandler } from 'express';

// Only announce that the authenticated query should be refreshed. Never stream worker data.
const screens = new Set<() => void>();
export const scannerOpen = () => screens.size > 0;
export function scannerChanged() {
  screens.forEach(refresh => {
    try { refresh(); } catch { screens.delete(refresh); }
  });
}

export const scannerEvents: RequestHandler = (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-cache, no-transform',
    'X-Accel-Buffering': 'no' });
  const send = () => { if (!res.destroyed && !res.writableEnded) res.write('data: refresh\n\n'); };
  screens.add(send);
  send();
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  // Reconnect periodically to recheck the session.
  const expiry = setTimeout(() => res.end(), 300000);
  res.once('close', () => {
    screens.delete(send);
    clearInterval(heartbeat);
    clearTimeout(expiry);
  });
};
