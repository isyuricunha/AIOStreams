import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExactSourceObservation,
  HlsPlaybackPlan,
  LocalFfmpegCapabilities,
} from '@aiostreams/core';
import {
  createVenaryoSoftwarePlanner,
  type VenaryoSoftwareCandidateRequest,
} from './venaryo-software-planning.js';

const calls = vi.hoisted(() => ({
  discover: vi.fn(),
  outputs: vi.fn(),
  plan: vi.fn(),
}));
vi.mock('@aiostreams/core', () => ({
  discoverLocalFfmpegCapabilities: calls.discover,
  localFfmpegOutputs: calls.outputs,
  planPlayback: calls.plan,
}));

const observed: ExactSourceObservation = {
  format: 'matroska',
  container: 'mkv',
  durationSeconds: 30,
  size: 4096,
  tracks: [
    { index: 0, type: 'video', codec: 'mjpeg', attachedPic: true },
    { index: 1, type: 'video', codec: 'h264' },
    { index: 2, type: 'audio', codec: 'ac3' },
  ],
};
const capability: LocalFfmpegCapabilities = {
  inputFormats: ['matroska'],
  hlsContainers: ['mpegts'],
  softwareEncoders: { video: 'libx264', audio: 'aac' },
  softwareDecoderCodecs: { video: ['h264'], audio: ['ac3'] },
  bitstreamFilters: { h264Mp4ToAnnexB: true, aacAdtsToAsc: false },
};
const lane = {
  videoCopy: ['h264'],
  audioCopy: [],
  videoEncode: ['h264'],
  audioEncode: ['aac'],
};
const request: VenaryoSoftwareCandidateRequest = {
  videoStreamIndex: 1,
  audioStreamIndex: 2,
  output: 'mpegts',
  client: { hls: [{ container: 'mpegts', video: ['h264'], audio: ['aac'] }] },
};
const plan: HlsPlaybackPlan = {
  mode: 'audio-only',
  container: 'mpegts',
  video: { action: 'copy', codec: 'h264', index: 1 },
  audio: { action: 'encode', codec: 'aac', index: 2 },
};
const ffmpeg = '/opt/managed/ffmpeg';
const setup = (max = 2) => {
  const lifetime = new AbortController();
  const planning = createVenaryoSoftwarePlanner(ffmpeg, lifetime.signal, max);
  return { planning, lifetime };
};

beforeEach(() => {
  vi.resetAllMocks();
  calls.discover.mockResolvedValue(capability);
  calls.outputs.mockReturnValue({ mpegts: lane });
  calls.plan.mockReturnValue(plan);
});

describe('Venaryo software planning', () => {
  it('does not inspect a binary without a usable selected observed source', async () => {
    const { planning, lifetime } = setup();
    expect(calls.discover).not.toHaveBeenCalled();
    for (const invalid of [
      { ...request, videoStreamIndex: 0 },
      { ...request, videoStreamIndex: 5 },
      { ...request, audioStreamIndex: 1 },
      { ...request, audioStreamIndex: null },
      { ...request, client: {} },
    ])
      await expect(
        planning.candidate(observed, invalid, lifetime.signal)
      ).resolves.toBeUndefined();
    expect(calls.discover).not.toHaveBeenCalled();
    expect(calls.plan).not.toHaveBeenCalled();
  });

  it('passes only measured selected codecs, leaves encoding off by default, and labels an opt-in candidate', async () => {
    const { planning, lifetime } = setup();
    calls.plan.mockReturnValueOnce({
      mode: 'inconclusive',
      reason: 'no-compatible-codecs',
    });
    await expect(
      planning.candidate(observed, request, lifetime.signal)
    ).resolves.toBeUndefined();
    expect(calls.outputs).toHaveBeenCalledWith(capability, {
      format: 'matroska',
      videoCodec: 'h264',
      audioCodec: 'ac3',
    });
    expect(calls.plan).toHaveBeenLastCalledWith(
      {
        container: 'mkv',
        video: observed.tracks[1],
        audio: observed.tracks[2],
      },
      request.client,
      { mpegts: { ...lane, videoEncode: [], audioEncode: [] } },
      {
        allowDirect: false,
        allowAudioCopy: undefined,
        allowVideoCopy: undefined,
        requestedOutputContainer: 'mpegts',
      }
    );
    await expect(
      planning.candidate(
        observed,
        { ...request, allowAudioEncode: true },
        lifetime.signal
      )
    ).resolves.toEqual({
      evidence: 'ffmpeg-software-listing',
      plan,
    });
    expect(calls.plan.mock.lastCall?.[2]).toEqual({
      mpegts: { ...lane, videoEncode: [] },
    });
    expect(calls.discover).toHaveBeenCalledOnce();
    expect(calls.discover).toHaveBeenCalledWith({
      ffmpegPath: ffmpeg,
      timeoutMs: 5000,
      signal: lifetime.signal,
    });
  });

  it('shares one inspection, bounds waiters and isolates per-request cancellation', async () => {
    const { planning, lifetime } = setup();
    const native = Promise.withResolvers<LocalFfmpegCapabilities>();
    calls.discover.mockReturnValue(native.promise);
    const one = new AbortController();
    const two = new AbortController();
    const cancelled = planning.candidate(observed, request, one.signal);
    const accepted = planning.candidate(observed, request, two.signal);
    await expect(
      planning.candidate(observed, request, two.signal)
    ).resolves.toBeUndefined();
    one.abort();
    await expect(cancelled).resolves.toBeUndefined();
    expect(lifetime.signal.aborted).toBe(false);
    const replace = planning.candidate(observed, request, two.signal);
    native.resolve(capability);
    await expect(accepted).resolves.toMatchObject({
      evidence: 'ffmpeg-software-listing',
    });
    await expect(replace).resolves.toMatchObject({
      evidence: 'ffmpeg-software-listing',
    });
    expect(calls.discover).toHaveBeenCalledOnce();
  });

  it('shuts down an in-flight check and waits on discovery without using stale results', async () => {
    const { planning, lifetime } = setup();
    const native = Promise.withResolvers<LocalFfmpegCapabilities>();
    calls.discover.mockReturnValue(native.promise);
    const candidate = planning.candidate(
      observed,
      request,
      new AbortController().signal
    );
    await Promise.resolve();
    lifetime.abort();
    await expect(candidate).resolves.toBeUndefined();
    const finished = vi.fn();
    const settle = planning.settle().then(finished);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    native.resolve(capability);
    await settle;
    await expect(
      planning.candidate(observed, request, new AbortController().signal)
    ).resolves.toBeUndefined();
    expect(calls.plan).not.toHaveBeenCalled();
  });

  it('memoizes a failed listing for this configured software runtime without leaking its error', async () => {
    const { planning, lifetime } = setup();
    calls.discover.mockRejectedValue(new Error('sensitive bootstrap details'));
    for (let i = 0; i < 2; i++) {
      await expect(
        planning.candidate(observed, request, lifetime.signal)
      ).resolves.toBeUndefined();
    }
    expect(calls.discover).toHaveBeenCalledOnce();
    expect(calls.plan).not.toHaveBeenCalled();
    await planning.settle();
  });
});
