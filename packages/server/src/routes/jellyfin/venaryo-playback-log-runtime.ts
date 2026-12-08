import { createLogger, PLAYBACK_MEMO_TTL } from '@aiostreams/core';
import { createPlaybackLogs } from './venaryo-playback-logs.js';

const logger = createLogger('playback');
export const playbackLogs: ReturnType<typeof createPlaybackLogs> =
  createPlaybackLogs(
    (event) => {
      const level =
        event.result === 'failed' || event.result === 'client-reported-failure'
          ? 'warn'
          : 'info';
      logger[level]({ ...event }, 'Venaryo playback');
    },
    { memoTtlMs: PLAYBACK_MEMO_TTL * 1000 }
  );
