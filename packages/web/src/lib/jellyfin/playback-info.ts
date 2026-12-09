import type { DiscoveryProgress } from './discovery-progress';
import React from 'react';
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { JellyfinClient, Purpose } from './client';
import { useSession } from './session';
import {
  chosenPlayer,
  playerSupport,
  type PlaySupport,
} from '@/lib/playback/player-choice';
import { currentHost } from '@/lib/hosts';
import { canOfferGrowingVod } from '@/lib/playback/venaryo-hls-browser';
import {
  allowsVenaryoBrowserFallback,
  firstPartyBase,
} from '@/lib/playback/venaryo-hls';
import { deviceProfile } from '@/lib/playback/device-profile';
import { settings, useSetting } from '@/lib/settings';
import { mayConvert } from '@/lib/playback/quality';
import { textSubtitles } from '@/lib/subtitles/tracks';
import type {
  MediaSegmentDtoQueryResult,
  MediaStream,
  PlaybackInfoResponse,
  SourceInfo,
} from './types';
import { useKey } from './queries';
import { useFeature, useServerInfo } from './server-info';

/** The quality cap, where the user may have the server convert. */
export function useMaxBitrate(): number | undefined {
  const { user } = useSession();
  const [quality] = useSetting(settings.player.quality);
  return quality && mayConvert(user) ? quality : undefined;
}

/** The first version carries the item's id; the web app keys every version by its own. */
function withOwnId(source: SourceInfo): SourceInfo {
  const id = source.aiostreams?.id;
  return id ? { ...source, Id: id } : source;
}

/* eslint-disable lingui/no-unlocalized-strings -- Jellyfin's field names */
/**
 * What a list is read for, a copied link included; playing a version names
 * it, which answers with all of it.
 */
const LISTED_FIELDS = [
  'Id',
  'Type',
  'Name',
  'Path',
  'RunTimeTicks',
  'aiostreams',
];
/* eslint-enable lingui/no-unlocalized-strings */

function browserHeaderMediation(client: JellyfinClient): boolean {
  return (
    allowsVenaryoBrowserFallback({
      host: currentHost().name,
      appPlayer: chosenPlayer().kind === 'app',
      quality: settings.player.quality.read(),
    }) &&
    canOfferGrowingVod() &&
    !!firstPartyBase(client.base, window.location.href)
  );
}

export async function requestPlaybackInfo(
  client: JellyfinClient,
  userId: string,
  itemId: string,
  opts: {
    refresh?: boolean;
    renewSource?: boolean;
    sourceId?: string;
    profile?: object;
    /** The list the server kept, however old. */
    kept?: boolean;
    /** What the versions may need; the chosen player's by default. */
    support?: PlaySupport;
    purpose?: Purpose;
    full?: boolean;
    maxBitrate?: number;
    addonSubtitles?: boolean;
    mediatedHeaders?: boolean;
    distinctHttpVersions?: boolean;
    discoveryStatus?: boolean;
    observeDiscovery?: (progress: DiscoveryProgress) => void;
    signal?: AbortSignal;
  } = {}
): Promise<PlaybackInfoResponse> {
  const support = opts.support ?? playerSupport();
  const listed =
    !opts.sourceId && !opts.full && opts.purpose !== 'download'
      ? { MediaSourceFields: LISTED_FIELDS.join(',') }
      : {};
  const addonSubtitles = opts.addonSubtitles ?? opts.purpose === 'download';
  const ask = (extra?: object) =>
    client.request<PlaybackInfoResponse>(
      'POST',
      `/Items/${itemId}/PlaybackInfo`,
      {
        body: {
          ...extra,
          UserId: userId,
          DeviceProfile: opts.profile ?? deviceProfile(opts.maxBitrate),
          ...(opts.maxBitrate && { MaxStreamingBitrate: opts.maxBitrate }),
          ...(opts.sourceId
            ? { MediaSourceId: opts.sourceId }
            : !opts.kept && { Fresh: true }),
          ...(!addonSubtitles && { SkipSubtitles: true }),
          ...(opts.refresh && { Refresh: true }),
          ...(opts.sourceId &&
            opts.renewSource && { VenaryoRenewSource: true }),
          AllVersions: true,
          ...(!opts.sourceId &&
            opts.purpose !== 'download' &&
            opts.distinctHttpVersions === true && {
              VenaryoDistinctHttpVersions: true,
            }),
          ...(!opts.sourceId &&
            opts.purpose !== 'download' &&
            opts.discoveryStatus === true && { VenaryoDiscoveryStatus: true }),
          ...(!opts.sourceId &&
            !opts.kept &&
            opts.purpose !== 'download' &&
            opts.observeDiscovery && { VenaryoDiscoveryProgress: true }),
          ...(support.headers && { EnableRequiredHttpHeaders: true }),
          ...(!support.headers &&
            opts.purpose !== 'download' &&
            !opts.support &&
            opts.mediatedHeaders === true && { VenaryoMediatedHeaders: true }),
          ...(support.youtube && { EnableYouTube: true }),
          ...(support.torrent && { EnableTorrents: true }),
          ...(support.usenet && { EnableUsenet: true }),
        },
        query: { userId, ...listed },
        purpose: opts.purpose,
        signal: opts.signal,
        observeDiscovery: opts.observeDiscovery,
        ...(opts.signal && { connectivity: false }),
      }
    );
  let info = await ask();
  // A server that converts weighs a file by the sound named, else it can skip
  // the check; subtitles are the player's own to draw.
  const named = opts.sourceId
    ? info.MediaSources?.find((s) => s.Id === opts.sourceId)
    : undefined;
  if (named?.SupportsTranscoding && named.DefaultAudioStreamIndex != null)
    info = await ask({
      AudioStreamIndex: named.DefaultAudioStreamIndex,
      SubtitleStreamIndex: -1,
    });
  return { ...info, MediaSources: info.MediaSources?.map(withOwnId) };
}

function useBrowserHeaderMediation() {
  const { client } = useSession();
  useSetting(settings.player.choice);
  useSetting(settings.player.link);
  useSetting(settings.player.quality);
  return browserHeaderMediation(client);
}

function usePlaybackInfoRequest(headerMediation: boolean) {
  const { client, user } = useSession();
  const maxBitrate = useMaxBitrate();
  const distinctHttpVersions = useFeature('distinctHttpVersions');
  const discoveryStatus = useFeature('discoveryStatus');
  return React.useCallback(
    (
      itemId: string,
      opts: {
        refresh?: boolean;
        renewSource?: boolean;
        sourceId?: string;
        kept?: boolean;
        purpose?: Purpose;
        full?: boolean;
        addonSubtitles?: boolean;
        signal?: AbortSignal;
        observeDiscovery?: (progress: DiscoveryProgress) => void;
      } = {}
    ) =>
      requestPlaybackInfo(client, user.Id!, itemId, {
        ...opts,
        mediatedHeaders: headerMediation,
        distinctHttpVersions,
        discoveryStatus,
        // Only playing a version takes the cap, which a list never shows.
        maxBitrate: opts.sourceId ? maxBitrate : undefined,
      }),
    [
      client,
      user.Id,
      maxBitrate,
      headerMediation,
      distinctHttpVersions,
      discoveryStatus,
    ]
  );
}

/** A scoped startup retry bypasses the browser query cache, but names the
 * version so the server does not fan out to every addon again. */
export function useNamedStartupPlaybackInfo() {
  const request = usePlaybackInfoRequest(useBrowserHeaderMediation());
  const renewSource = useFeature('renewSource');
  return React.useCallback(
    (itemId: string, sourceId: string, signal: AbortSignal) =>
      request(itemId, { sourceId, signal, renewSource }),
    [request, renewSource]
  );
}

export function usePlaybackInfoOptions() {
  const headerMediation = useBrowserHeaderMediation();
  const request = usePlaybackInfoRequest(headerMediation);
  const distinctHttpVersions = useFeature('distinctHttpVersions');
  const discoveryStatus = useFeature('discoveryStatus');
  const discoveryProgress = useFeature('discoveryProgress');
  const key = useKey();
  const maxBitrate = useMaxBitrate();
  const [p2p] = useSetting(settings.p2p.enabled);
  const [usenet] = useSetting(settings.usenet.enabled);
  return React.useCallback(
    (
      itemId: string,
      sourceId?: string,
      opts: {
        purpose?: Purpose;
        full?: boolean;
        addonSubtitles?: boolean;
        observeDiscovery?: (progress: DiscoveryProgress) => void;
      } = {}
    ) =>
      queryOptions({
        queryKey: [
          ...key,
          'playback-info',
          ...(headerMediation && opts.purpose !== 'download'
            ? ['venaryo-mediated-headers']
            : []),
          ...(distinctHttpVersions && !sourceId && opts.purpose !== 'download'
            ? ['venaryo-distinct-http']
            : []),
          ...(discoveryStatus && !sourceId && opts.purpose !== 'download'
            ? ['venaryo-discovery-status']
            : []),
          itemId,
          sourceId ?? null,
          ...(opts.purpose ? [opts.purpose] : []),
          ...(opts.full ? ['full'] : []),
          ...(opts.addonSubtitles ? ['addon-subtitles'] : []),
          ...(sourceId && maxBitrate ? [maxBitrate] : []),
          ...(p2p ? ['p2p'] : []),
          ...(usenet ? ['usenet'] : []),
        ],
        queryFn: (context) => {
          const { observeDiscovery, ...rest } = opts;
          return request(itemId, {
            sourceId,
            ...rest,
            ...(discoveryProgress &&
              !sourceId &&
              !opts.purpose &&
              observeDiscovery && { signal: context.signal, observeDiscovery }),
          });
        },
        staleTime: 10 * 60_000,
      }),
    [
      key,
      request,
      maxBitrate,
      p2p,
      usenet,
      headerMediation,
      distinctHttpVersions,
      discoveryStatus,
      discoveryProgress,
    ]
  );
}

/** About as long as the server reuses a list by default. */
export const PRELOADED_MS = 3 * 60_000;

/**
 * The version list asks on every open, as the server decides when a result is
 * too old; the player reuses whatever the list showed. The player's own list
 * (`kept`) asks once, as asking again can search every indexer anew.
 */
export function usePlaybackInfo(
  itemId: string,
  opts: {
    listing?: boolean;
    /** The list takes one asked for in the last `PRELOADED_MS`. */
    preloaded?: boolean;
    kept?: boolean;
    sourceId?: string;
    enabled?: boolean;
    purpose?: Purpose;
    observeDiscovery?: (progress: DiscoveryProgress) => void;
  } = {}
) {
  const options = usePlaybackInfoOptions();
  const request = usePlaybackInfoRequest(useBrowserHeaderMediation());
  const progress = useFeature('discoveryProgress');
  return useQuery({
    ...options(itemId, opts.sourceId, { purpose: opts.purpose }),
    ...(progress &&
      opts.listing &&
      !opts.kept &&
      !opts.sourceId &&
      !opts.purpose &&
      opts.observeDiscovery && {
        queryFn: ({ signal }) =>
          request(itemId, { signal, observeDiscovery: opts.observeDiscovery }),
      }),
    ...(opts.kept && {
      queryFn: () => request(itemId, { kept: true, purpose: opts.purpose }),
      staleTime: Infinity,
    }),
    refetchOnMount: opts.listing
      ? (query) =>
          opts.preloaded &&
          Date.now() - query.state.dataUpdatedAt <
            (query.state.data?.VenaryoDiscoveryRetryable === true
              ? 10_000
              : PRELOADED_MS)
            ? false
            : 'always'
      : true,
    enabled: opts.enabled ?? true,
  });
}

const NO_STREAMS: MediaStream[] = [];

/**
 * The server lists the addons' subtitles after a version's own, and a probe
 * meanwhile can renumber every stream, so these are numbered on from it.
 */
export function useLaterSubtitles(
  itemId: string,
  source: SourceInfo,
  enabled: boolean
): MediaStream[] {
  const options = usePlaybackInfoOptions();
  const { stock } = useServerInfo();
  const { data } = useQuery({
    ...options(itemId, source.Id ?? undefined, { addonSubtitles: true }),
    enabled: enabled && !stock && !!source.Id,
    // A new list can replace the one it came from.
    gcTime: 0,
  });
  return React.useMemo(() => {
    const later = data?.MediaSources?.find((s) => s.Id === source.Id);
    const added = later
      ? textSubtitles(later).slice(textSubtitles(source).length)
      : [];
    if (!added.length) return NO_STREAMS;
    const last = Math.max(
      -1,
      ...(source.MediaStreams ?? []).map((s) => s.Index ?? -1)
    );
    return added.map((s, i) => ({ ...s, Index: last + 1 + i }));
  }, [data, source]);
}

export function useRefreshPlaybackInfo(
  itemId: string,
  purpose?: Purpose,
  observeDiscovery?: (progress: DiscoveryProgress) => void
) {
  const queryClient = useQueryClient();
  const request = usePlaybackInfoRequest(useBrowserHeaderMediation());
  const options = usePlaybackInfoOptions();
  const progress = useFeature('discoveryProgress');
  return useMutation({
    // An explicit discovery retry is one request, not mutation retry fan-out.
    retry: false,
    mutationFn: async () => {
      const key = options(itemId, undefined, { purpose }).queryKey;
      return {
        key,
        data: await request(itemId, {
          refresh: true,
          purpose,
          observeDiscovery: progress && !purpose ? observeDiscovery : undefined,
        }),
      };
    },
    onSuccess: ({ key, data }) => queryClient.setQueryData(key, data),
  });
}

/** Intro, recap and credits times, looked up once the server has a runtime. */
export function useSegments(itemId: string) {
  const { client } = useSession();
  return useQuery({
    queryKey: [...useKey(), 'segments', itemId],
    meta: { cache: 'titles' },
    queryFn: () =>
      client.get<MediaSegmentDtoQueryResult>(`/MediaSegments/${itemId}`),
    staleTime: 60 * 60_000,
  });
}
