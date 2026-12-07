import type {
  DirectPlayCapability,
  HlsContainer,
  HlsPlaybackCapability,
  PlaybackCapabilities,
} from './plan.js';

interface JellyfinHlsCapability extends HlsPlaybackCapability {
  readonly maxAudioChannels?: number;
}

/** Client-advertised formats, not proof against a specific media file. */
export interface JellyfinPlaybackProfile {
  readonly capabilities: PlaybackCapabilities & {
    readonly hls?: readonly JellyfinHlsCapability[];
  };
  readonly maxStreamingBitrate?: number;
  readonly maxStaticBitrate?: number;
  readonly hasUnresolvedConstraints?: true;
}

const MAX_ROWS = 128;
const MAX_LIST_LENGTH = 1024;
const MAX_LIST_ENTRIES = 64;
const FORMAT_TOKEN = /^[a-z0-9][a-z0-9_-]*$/;
const NON_VIDEO_TYPES = new Set(['audio', 'photo', 'subtitle', 'lyric']);
const MANIFEST_CONTAINERS = new Set(['hls', 'applehttp', 'dash', 'm3u8']);
const CONTAINER_ALIASES: ReadonlyMap<string, string> = new Map([
  ['ts', 'mpegts'],
  ['matroska', 'mkv'],
]);
const CODEC_ALIASES: ReadonlyMap<string, string> = new Map([
  ['avc', 'h264'],
  ['avc1', 'h264'],
  ['h265', 'hevc'],
  ['ac-3', 'ac3'],
  ['ec-3', 'eac3'],
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function token(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim().toLowerCase() : undefined;
}

/** Keep ordering and only interpret positive, explicit Jellyfin lists. */
function selectors(
  value: unknown,
  aliases: ReadonlyMap<string, string>
): string[] | undefined {
  if (typeof value !== 'string' || value.length > MAX_LIST_LENGTH)
    return undefined;
  const entries = value.split(',').map((entry) => entry.trim().toLowerCase());
  if (
    entries.length > MAX_LIST_ENTRIES ||
    entries.some((entry) => !FORMAT_TOKEN.test(entry))
  )
    return undefined;
  return [...new Set(entries.map((entry) => aliases.get(entry) ?? entry))];
}

function profileRows(value: unknown): unknown[] | undefined {
  // An explicit empty array means no advertised profiles, not missing evidence.
  return Array.isArray(value) && value.length <= MAX_ROWS ? value : undefined;
}

function directCapabilities(
  value: unknown
): DirectPlayCapability[] | undefined {
  const rows = profileRows(value);
  if (!rows) return undefined;
  const direct: DirectPlayCapability[] = [];
  for (const input of rows) {
    const row = asRecord(input);
    if (!row) return undefined;
    const type = token(row.Type);
    if (type !== 'video') {
      if (type && NON_VIDEO_TYPES.has(type)) continue;
      return undefined;
    }
    // The app's native/WebGPU player explicitly declares one unconstrained
    // Video rule (`{ Type: 'Video' }`). Jellyfin treats its omitted selectors
    // as match-all. Never infer a wildcard from a partial or blank rule.
    if (
      rows.length === 1 &&
      row.Type === 'Video' &&
      Object.hasOwn(row, 'Type') &&
      Object.keys(row).length === 1
    )
      return [{ container: '*', video: '*', audio: '*' }];
    const containers = selectors(row.Container, CONTAINER_ALIASES);
    const video = selectors(row.VideoCodec, CODEC_ALIASES);
    const audio = selectors(row.AudioCodec, CODEC_ALIASES);
    if (!containers || !video || !audio) return undefined;
    for (const container of containers) {
      if (!MANIFEST_CONTAINERS.has(container))
        direct.push({ container, video, audio });
    }
  }
  return direct;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function audioChannels(value: unknown): number | undefined {
  // Jellyfin's TranscodingProfile.MaxAudioChannels is a decimal string.
  return typeof value === 'string' && /^[1-9]\d{0,8}$/.test(value)
    ? Number(value)
    : undefined;
}

function hlsContainer(value: string): HlsContainer | undefined {
  if (value === 'ts' || value === 'mpegts') return 'mpegts';
  if (value === 'mp4' || value === 'fmp4') return 'fmp4';
  return undefined;
}

function hasUnsupportedConditions(value: unknown): boolean {
  return value != null && !(Array.isArray(value) && value.length === 0);
}

function hlsCapabilities(value: unknown): {
  hls?: JellyfinHlsCapability[];
  hasUnresolvedConstraints?: true;
} {
  const rows = profileRows(value);
  if (!rows) return {};
  const hls: JellyfinHlsCapability[] = [];
  let hasUnresolvedConstraints: true | undefined;
  for (const input of rows) {
    const row = asRecord(input);
    if (!row) return {};
    const type = token(row.Type);
    if (type !== 'video') {
      if (type && NON_VIDEO_TYPES.has(type)) continue;
      return {};
    }
    // Streaming is Jellyfin's default encoding context. Static is not live HLS.
    const context =
      row.Context === undefined ? 'streaming' : token(row.Context);
    if (context === 'static') continue;
    if (context !== 'streaming') return {};
    const protocol = token(row.Protocol);
    if (protocol === 'http') continue;
    if (protocol !== 'hls') return {};
    const rawContainer = token(row.Container);
    if (!rawContainer || !FORMAT_TOKEN.test(rawContainer)) return {};
    const container = hlsContainer(rawContainer);
    if (!container) continue;
    const maxAudioChannels = audioChannels(row.MaxAudioChannels);
    if (
      hasUnsupportedConditions(row.Conditions) ||
      (row.EnableMpegtsM2TsMode != null &&
        row.EnableMpegtsM2TsMode !== false) ||
      (row.MaxAudioChannels != null && maxAudioChannels === undefined)
    ) {
      hasUnresolvedConstraints = true;
      continue;
    }
    const video = selectors(row.VideoCodec, CODEC_ALIASES);
    const audio = selectors(row.AudioCodec, CODEC_ALIASES);
    if (!video || !audio) return {};
    hls.push({
      container,
      video,
      audio,
      ...(maxAudioChannels !== undefined && { maxAudioChannels }),
    });
  }
  return {
    ...(hls.length || !hasUnresolvedConstraints ? { hls } : {}),
    ...(hasUnresolvedConstraints && { hasUnresolvedConstraints }),
  };
}

/**
 * Normalize Jellyfin's video profiles without flattening container/codec
 * combinations. Missing or incomplete evidence leaves a lane absent; an empty
 * lane means the well-formed declarations offer no option for that lane.
 * Apply any advertised bitrate/channel limits before using a resulting plan.
 */
export function normalizeJellyfinPlaybackProfile(
  input: unknown
): JellyfinPlaybackProfile {
  const profile = asRecord(input);
  if (!profile) return { capabilities: {} };
  const maxStreamingBitrate = positiveInteger(profile.MaxStreamingBitrate);
  const maxStaticBitrate = positiveInteger(profile.MaxStaticBitrate);
  const limits = {
    ...(maxStreamingBitrate !== undefined && { maxStreamingBitrate }),
    ...(maxStaticBitrate !== undefined && { maxStaticBitrate }),
  };
  // Codec and container profile conditions can override simple format lists.
  // This adapter cannot evaluate them against a source or encoded output.
  if (
    hasUnsupportedConditions(profile.ContainerProfiles) ||
    hasUnsupportedConditions(profile.CodecProfiles) ||
    (profile.MaxStreamingBitrate != null &&
      maxStreamingBitrate === undefined) ||
    (profile.MaxStaticBitrate != null && maxStaticBitrate === undefined)
  ) {
    return { capabilities: {}, ...limits, hasUnresolvedConstraints: true };
  }
  const direct = directCapabilities(profile.DirectPlayProfiles);
  const { hls, hasUnresolvedConstraints } = hlsCapabilities(
    profile.TranscodingProfiles
  );
  return {
    capabilities: { ...(direct && { direct }), ...(hls && { hls }) },
    ...limits,
    ...(hasUnresolvedConstraints && { hasUnresolvedConstraints }),
  };
}
