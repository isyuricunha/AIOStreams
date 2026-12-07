import React from 'react';
import type { JellyfinClient } from '@/lib/jellyfin/client';
import { prepareVenaryoBrowserAutomatically } from './venaryo-hls-browser';
import type { AutomaticVenaryoHlsPlayback } from './venaryo-hls';

export function useAutomaticVenaryoPlayback(
  client: JellyfinClient,
  itemId: string,
  enabled: boolean
) {
  const [result, setResult] = React.useState<{
    readonly client: JellyfinClient;
    readonly itemId: string;
    readonly lease?: AutomaticVenaryoHlsPlayback;
    readonly attemptedSourceId?: string;
  }>();
  const abandoned = React.useRef(false);
  const lifetime = React.useRef<AbortController | undefined>(undefined);
  const discard = React.useCallback(() => {
    abandoned.current = true;
    lifetime.current?.abort();
    setResult((previous) => ({
      client,
      itemId,
      attemptedSourceId:
        previous?.client === client && previous.itemId === itemId
          ? previous.attemptedSourceId
          : undefined,
    }));
  }, [client, itemId]);
  React.useEffect(() => {
    if (!enabled || abandoned.current) return;
    const controller = new AbortController();
    lifetime.current = controller;
    void Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      const lease = await prepareVenaryoBrowserAutomatically(
        client,
        itemId,
        controller.signal
      ).catch(() => undefined);
      if (controller.signal.aborted || lifetime.current !== controller) {
        void lease?.close();
        return;
      }
      if (!lease) abandoned.current = true;
      setResult({ client, itemId, lease, attemptedSourceId: lease?.sourceId });
    });
    return () => {
      controller.abort();
      if (lifetime.current === controller) lifetime.current = undefined;
    };
  }, [client, itemId, enabled]);

  const here =
    result?.client === client && result.itemId === itemId ? result : undefined;
  return {
    pending: enabled && !here && !abandoned.current,
    lease: enabled ? here?.lease : undefined,
    attemptedSourceId: here?.attemptedSourceId,
    discard,
  };
}
