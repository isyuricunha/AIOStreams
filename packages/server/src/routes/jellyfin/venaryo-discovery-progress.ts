import type { Response } from 'express';
import type { DiscoveryProgress } from '@aiostreams/core';

/** Same authenticated response, with an optional progress envelope. The
 * ordinary JSON reply remains untouched unless progress was actually sent. */
export function discoveryResponse(res: Response, enabled: boolean) {
  let streaming = false;
  let closed = false;
  let frames = 0;
  res.once('close', () => {
    closed = true;
  });
  return {
    observe: enabled
      ? (progress: DiscoveryProgress) => {
          if (
            closed ||
            res.writableEnded ||
            res.writableNeedDrain ||
            frames >= 256
          )
            return;
          if (!streaming) {
            res.set({
              'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Accel-Buffering': 'no',
            });
            streaming = true;
          }
          frames++;
          res.write(JSON.stringify({ type: 'progress', ...progress }) + '\n');
          (res as Response & { flush?: () => void }).flush?.();
        }
      : undefined,
    send: (data: object) => {
      if (closed || res.writableEnded) return;
      if (streaming) res.end(JSON.stringify({ type: 'result', data }) + '\n');
      else res.json(data);
    },
  };
}
