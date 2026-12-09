import { basename, delimiter, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExactSourceObservation,
  HlsPlaybackPlan,
  ProgressiveHttpReader,
} from '@aiostreams/core';
import { createVenaryoRuntime } from './venaryo-runtime.js';
import type { VenaryoSoftwareCandidateRequest } from './venaryo-software-planning.js';

const calls = vi.hoisted(() => ({
  createReader: vi.fn(),
  createWorker: vi.fn(),
  createHealth: vi.fn(),
  createExact: vi.fn(),
  observe: vi.fn(),
  probeTransport: vi.fn(),
  probe: vi.fn(),
  openProgressiveReader: vi.fn(),
  openSequentialReader: vi.fn(),
  HttpSourceError: class extends Error {
    constructor(readonly reason: string) {
      super(reason);
    }
  },
  inspectProgressiveOpening: vi.fn(),
  read: vi.fn(),
  start: vi.fn(),
  videoSourceAdmitted: vi.fn(),
  surroundSourceAdmitted: vi.fn(),
  closeReader: vi.fn(),
  closeWorker: vi.fn(),
  softwareCandidate: vi.fn(),
  settleSoftware: vi.fn(),
}));

vi.mock('@aiostreams/core', () => ({
  encodeSignedPayload: () => 'synthetic-media-only',
  createHttpSourceReader: calls.createReader,
  createLogger: () => ({ warn: vi.fn() }),
  HttpSourceError: calls.HttpSourceError,
  isHlsVideoEncodeSource: calls.videoSourceAdmitted,
  isHlsSurroundEncodeSource: calls.surroundSourceAdmitted,
  HlsWorker: class {
    constructor(options: unknown) {
      calls.createWorker(options);
    }
    start = calls.start;
    close = calls.closeWorker;
  },
  ExactSourceProber: class {
    constructor(options: unknown) {
      calls.createExact(options);
    }
    probe = calls.observe;
  },
  StreamHealthEngine: class {
    constructor(transport: unknown) {
      calls.createHealth(transport);
    }
    probe = calls.probe;
  },
}));

vi.mock('./venaryo-software-planning.js', () => ({
  createVenaryoSoftwarePlanner: () => ({
    candidate: calls.softwareCandidate,
    settle: calls.settleSoftware,
  }),
}));

const grant = {
  principalScope: 'profile-one',
  credentialScope: 'public',
  origin: 'https://media.example.com',
};
const config = {
  enabled: true,
  origins: [grant],
  tlsCompatibility: false,
  ffmpegPath: process.execPath,
  maxConcurrent: 1,
  maxArtifacts: 2,
  maxInputBytes: 2 * 1024 ** 3,
  maxOutputBytes: 512 * 1024 ** 2,
};
const source = {
  principalScope: grant.principalScope,
  credentialScope: grant.credentialScope,
  url: `${grant.origin}/movie?synthetic=not-for-ffmpeg`,
};
const media = { format: 'mov', durationSeconds: 5 } as const;
const observation: ExactSourceObservation = {
  ...media,
  container: 'mp4',
  size: 16,
  tracks: [
    { type: 'video', index: 0, codec: 'h264' },
    { type: 'audio', index: 1, codec: 'aac' },
  ],
};
const create = (options = config) =>
  createVenaryoRuntime(options, process.execPath);
const plan: HlsPlaybackPlan = {
  mode: 'remux',
  container: 'fmp4',
  video: { index: 0, codec: 'h264', action: 'copy' },
  audio: { index: 1, codec: 'aac', action: 'copy' },
};

beforeEach(() => {
  vi.resetAllMocks();
  calls.createReader.mockReturnValue({
    probeTransport: calls.probeTransport,
    openProgressiveReader: calls.openProgressiveReader,
    openSequentialReader: calls.openSequentialReader,
    inspectProgressiveOpening: calls.inspectProgressiveOpening,
    close: calls.closeReader,
  });
  calls.openProgressiveReader.mockResolvedValue({
    size: 16,
    open: calls.read,
    // The transport implementation does not expose these. An accidental extra
    // property still must not reach the proc boundary.
    unexpected: source.url,
  });
  calls.read.mockImplementation(() => Promise.resolve(Readable.from(['test'])));
  calls.observe.mockResolvedValue(observation);
  calls.softwareCandidate.mockResolvedValue({
    evidence: 'ffmpeg-software-listing',
    plan,
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('Venaryo server runtime composition', () => {
  it('allocates no worker, transport or probe cache when disabled or ungranted', () => {
    expect(create({ ...config, enabled: false })).toBeUndefined();
    expect(create({ ...config, origins: [] })).toBeUndefined();
    expect(calls.createReader).not.toHaveBeenCalled();
    expect(calls.createWorker).not.toHaveBeenCalled();
    expect(calls.createHealth).not.toHaveBeenCalled();
    expect(calls.createExact).not.toHaveBeenCalled();
  });

  it('opens the server-resolved public lane without static grants and forwards only source-provided headers', async () => {
    const runtime = createVenaryoRuntime(
      { ...config, origins: [] },
      process.execPath,
      undefined,
      'https://player.example.com'
    )!;
    expect(runtime).toBeDefined();
    expect(calls.createReader).toHaveBeenCalledExactlyOnceWith([], {
      resolvedPublic: {
        tlsCompatibility: false,
        excludedOrigin: 'https://player.example.com',
      },
    });
    const publicSource = {
      ...source,
      credentialScope: 'public-direct',
      headers: { Referer: 'https://provider.example.com' },
    };
    await runtime.openSource(publicSource);
    expect(calls.openProgressiveReader).toHaveBeenCalledWith(
      publicSource,
      expect.any(AbortSignal)
    );
    await runtime.close();
  });

  it('opts only the resolved public transport into global TLS compatibility', async () => {
    const runtime = createVenaryoRuntime(
      { ...config, origins: [], tlsCompatibility: true },
      process.execPath,
      undefined,
      'https://player.example.com'
    )!;
    expect(calls.createReader).toHaveBeenCalledExactlyOnceWith([], {
      resolvedPublic: {
        excludedOrigin: 'https://player.example.com',
        tlsCompatibility: true,
        onTlsCompatibility: expect.any(Function),
      },
    });
    await runtime.close();
  });

  it('passes only scoped grants and bounded worker options without opening a source', async () => {
    const runtime = create({
      ...config,
      origins: [
        {
          ...grant,
          ...{ headers: ['authorization'], pinnedAddress: 'private' },
        },
      ],
    })!;
    expect(calls.createReader).toHaveBeenCalledOnce();
    expect(calls.createReader).toHaveBeenCalledWith([grant], undefined);
    expect(calls.createWorker).toHaveBeenCalledWith({
      ffmpegPath: config.ffmpegPath,
      maxConcurrent: config.maxConcurrent,
      maxArtifacts: config.maxArtifacts,
      maxInputBytes: config.maxInputBytes,
      maxOutputBytes: config.maxOutputBytes,
    });
    expect(calls.createHealth).toHaveBeenCalledWith(calls.probeTransport);
    expect(calls.createExact).not.toHaveBeenCalled();
    expect(calls.openProgressiveReader).not.toHaveBeenCalled();
    expect(calls.start).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('rejects credential headers without stripping them or contacting the source', async () => {
    const runtime = create(config)!;
    const protectedSource = {
      ...source,
      headers: { Authorization: 'private' },
    };
    await expect(runtime.probe(protectedSource)).rejects.toMatchObject({
      code: 'unsupported-source',
    });
    await expect(runtime.openSource(protectedSource)).rejects.toMatchObject({
      code: 'unsupported-source',
    });
    expect(calls.openProgressiveReader).not.toHaveBeenCalled();
    expect(calls.probe).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('uses only the explicit private grant for a recognized progressive asset and does not promote public access', async () => {
    const exact = { ...grant, credentialScope: 'private-sidecar' };
    const runtime = createVenaryoRuntime(
      { ...config, origins: [grant, exact] },
      process.execPath,
      grant.origin
    )!;
    const url = grant.origin + '/af/r/' + '2'.repeat(32) + '.mp4';
    const input = { ...source, url, credentialScope: exact.credentialScope };
    const actor = {
      uuid: 'owner',
      profileId: 'profile',
      revision: 'rev',
      session: 'test',
    };
    await expect(runtime.openSource(input)).rejects.toMatchObject({
      code: 'unsupported-source',
    });
    await expect(
      runtime.openSource(
        { ...input, credentialScope: 'public-direct' },
        undefined,
        actor
      )
    ).rejects.toMatchObject({ code: 'unsupported-source' });
    await expect(
      runtime.openSource(
        { ...input, headers: { cookie: 'externally-set' } },
        undefined,
        actor
      )
    ).rejects.toMatchObject({ code: 'unsupported-source' });
    expect(calls.openProgressiveReader).not.toHaveBeenCalled();
    await runtime.openSource(input, undefined, actor);
    expect(calls.openProgressiveReader.mock.calls[0][0]).toMatchObject({
      url,
      headers: { authorization: 'VenaryoWorker synthetic-media-only' },
    });
    expect(calls.createReader).toHaveBeenCalledWith(
      [{ ...exact, headers: ['authorization'] }],
      { rejectRedirects: true }
    );
    await runtime.close();
  });

  it('observes the exact reader before one worker start, without source URL or headers', async () => {
    const runtime = create()!;
    const setup = new AbortController();
    const open = await runtime.openSource(source, setup.signal);
    const setupSignal = calls.openProgressiveReader.mock
      .calls[0][1] as AbortSignal;
    expect(Object.keys(open)).toEqual([
      'softwareCandidate',
      'observe',
      'relay',
      'start',
    ]);
    const software: VenaryoSoftwareCandidateRequest = {
      videoStreamIndex: 0,
      audioStreamIndex: 1,
      client: { hls: [{ container: 'fmp4', video: ['h264'], audio: ['aac'] }] },
    };
    await expect(open.softwareCandidate(software)).rejects.toMatchObject({
      code: 'unobserved-source',
    });
    expect(calls.softwareCandidate).not.toHaveBeenCalled();
    expect(() => open.start(plan)).toThrow('unobserved-source');
    expect(calls.start).not.toHaveBeenCalled();
    calls.observe.mockImplementationOnce(
      async (reader: ProgressiveHttpReader, signal: AbortSignal) => {
        const stream = await reader.open(0, 4, signal);
        expect(await stream.toArray()).toEqual(['test']);
        return observation;
      }
    );
    await expect(open.observe(setup.signal)).resolves.toBe(observation);
    await expect(open.observe(setup.signal)).resolves.toBe(observation);
    expect(calls.observe).toHaveBeenCalledOnce();
    await expect(open.softwareCandidate(software)).resolves.toMatchObject({
      evidence: 'ffmpeg-software-listing',
    });
    expect(calls.softwareCandidate).toHaveBeenCalledWith(
      observation,
      software,
      expect.any(AbortSignal)
    );
    expect(calls.start).not.toHaveBeenCalled();
    expect(calls.createExact).toHaveBeenCalledWith({
      ffprobePath: process.execPath,
      maxConcurrent: 1,
      maxInputBytes: 24 * 1024 ** 2,
      timeoutMs: 8000,
      maxRanges: 64,
    });
    const [observedReader] = calls.observe.mock.calls[0];
    expect(Object.keys(observedReader)).toEqual(['size', 'open']);
    const playback = new AbortController();
    const job = {};
    calls.start.mockReturnValue(job);
    expect(open.start(plan, playback.signal)).toBe(job);
    const [input, requestedPlan, jobSignal] = calls.start.mock.calls[0];
    expect(input).toStrictEqual({ reader: observedReader, ...media });
    expect(input.reader).toBe(observedReader);
    expect(calls.videoSourceAdmitted).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).not.toContain('not-for-ffmpeg');
    expect(requestedPlan).toBe(plan);
    expect(jobSignal.aborted).toBe(false);
    expect(() => open.start(plan)).toThrow('source-in-use');
    setup.abort();
    expect(setupSignal.aborted).toBe(true);
    expect(jobSignal.aborted).toBe(true);
    expect(() => open.start(plan)).toThrow('cancelled');
    await runtime.close();
    expect(calls.settleSoftware).toHaveBeenCalledOnce();
    await expect(
      observedReader.open(0, 4, playback.signal)
    ).rejects.toMatchObject({ code: 'closed' });
    expect(() => open.start(plan)).toThrow('closed');
  });

  it('exposes original bytes only after exact observation and never starts a worker', async () => {
    const runtime = create()!;
    const setup = new AbortController();
    const open = await runtime.openSource(source, setup.signal);
    expect(() => open.relay!()).toThrow('unobserved-source');
    await open.observe();
    const relay = open.relay!();
    expect(relay.size).toBe(16);
    expect(Object.keys(relay)).toEqual(['size', 'open']);
    const stream = await relay.open(0, 4, new AbortController().signal);
    expect(await stream.toArray()).toEqual(['test']);
    expect(calls.start).not.toHaveBeenCalled();
    expect(() => open.start(plan)).toThrow('source-in-use');
    expect(() => open.relay!()).toThrow('source-in-use');
    setup.abort();
    await expect(
      relay.open(0, 4, new AbortController().signal)
    ).rejects.toMatchObject({ code: 'cancelled' });
    await runtime.close();
  });

  it('passes only the exact selected observed video to the encoding worker', async () => {
    const runtime = create()!;
    const selected: ExactSourceObservation['tracks'][number] = Object.freeze({
      type: 'video',
      index: 3,
      codec: 'mpeg2video',
      profile: 'Main',
      attachedPic: false,
      width: 1280,
      height: 720,
      fieldOrder: 'progressive',
      bitDepth: 8,
      chromaSubsampling: '420',
      pixelFormat: 'yuv420p',
      colorRange: 'tv',
      colorPrimaries: 'bt709',
      colorSpace: 'bt709',
      colorTransfer: 'bt709',
      frameRate: { numerator: 30000, denominator: 1001 },
      averageFrameRate: { numerator: 30000, denominator: 1001 },
      sampleAspectRatio: { numerator: 1, denominator: 1 },
      displayAspectRatio: { numerator: 16, denominator: 9 },
      reportedVideoSideData: {
        types: ['CPB properties'],
        displayMatrixReported: false,
        rotateTagReported: false,
        hdrMarkers: [],
      },
    });
    const sourceFacts: ExactSourceObservation = {
      ...observation,
      format: 'mpegts',
      container: 'mpegts',
      tracks: [
        Object.freeze({ ...selected, index: 0 }),
        ...observation.tracks.slice(1),
        selected,
      ],
    };
    calls.observe.mockResolvedValueOnce(sourceFacts);
    calls.videoSourceAdmitted.mockImplementation((track) => track === selected);
    const open = await runtime.openSource(source);
    await open.observe();
    const encode: HlsPlaybackPlan = {
      mode: 'video-only',
      container: 'mpegts',
      video: { index: 3, codec: 'h264', action: 'encode' },
      audio: { index: 1, codec: 'aac', action: 'copy' },
    };
    const otherVideo = { ...encode, video: { ...encode.video, index: 0 } };
    const audioAsVideo = { ...encode, video: { ...encode.video, index: 1 } };
    const unknownVideo = { ...encode, video: { ...encode.video, index: 5 } };
    expect(() => open.start(otherVideo)).toThrow('unsupported-source');
    expect(calls.videoSourceAdmitted).toHaveBeenCalledWith(
      sourceFacts.tracks[0],
      'mpegts',
      0
    );
    expect(() => open.start(audioAsVideo)).toThrow('unsupported-source');
    expect(() => open.start(unknownVideo)).toThrow('unsupported-source');
    expect(calls.videoSourceAdmitted).toHaveBeenCalledOnce();
    expect(calls.start).not.toHaveBeenCalled();
    open.start(encode);
    expect(calls.videoSourceAdmitted).toHaveBeenLastCalledWith(
      selected,
      'mpegts',
      3
    );
    const [input, planFromLease] = calls.start.mock.calls[0];
    expect(input.videoEncodeSource).toBe(selected);
    expect(input.reader).toBe(calls.observe.mock.calls[0][0]);
    expect(input.format).toBe('mpegts');
    expect(planFromLease).toBe(encode);
    expect(JSON.stringify(input)).not.toContain('not-for-ffmpeg');
    await runtime.close();
  });

  it('does not add video encode evidence when only the audio is encoded', async () => {
    const runtime = create()!;
    const open = await runtime.openSource(source);
    await open.observe();
    const encode: HlsPlaybackPlan = {
      mode: 'audio-only',
      container: 'mpegts',
      video: { index: 0, codec: 'h264', action: 'copy' },
      audio: { index: 1, codec: 'aac', action: 'encode' },
    };
    open.start(encode);
    expect(calls.videoSourceAdmitted).not.toHaveBeenCalled();
    expect(calls.start.mock.calls[0][0]).not.toHaveProperty(
      'videoEncodeSource'
    );
    await runtime.close();
  });

  it('passes only the observed selected surround track and rejects an unsupported layout before spawning', async () => {
    const runtime = create()!;
    const selected = Object.freeze({
      type: 'audio' as const,
      index: 3,
      codec: 'eac3',
      channels: 6,
      channelLayout: '5.1(side)',
      sampleRate: 48000,
    });
    const other = { ...selected, index: 1, channelLayout: '7.1' };
    calls.observe.mockResolvedValueOnce({
      ...observation,
      format: 'matroska',
      container: 'mkv',
      tracks: [observation.tracks[0], other, selected],
    });
    calls.surroundSourceAdmitted.mockImplementation(
      (track) => track === selected
    );
    const open = await runtime.openSource(source);
    await open.observe();
    const encode: HlsPlaybackPlan = {
      mode: 'audio-only',
      container: 'mpegts',
      video: { index: 0, codec: 'h264', action: 'copy' },
      audio: { index: 3, codec: 'aac', action: 'encode' },
    };
    expect(() =>
      open.start({ ...encode, audio: { ...encode.audio, index: 1 } })
    ).toThrow('unsupported-source');
    expect(calls.start).not.toHaveBeenCalled();
    open.start(encode);
    expect(calls.surroundSourceAdmitted).toHaveBeenLastCalledWith(
      selected,
      'matroska',
      3
    );
    expect(calls.start.mock.calls[0][0].surroundEncodeSource).toBe(selected);
    await runtime.close();
  });

  it('resolves the native bare executable from absolute PATH and honors a lower input cap', async () => {
    vi.stubEnv('PATH', ['.', '', dirname(process.execPath)].join(delimiter));
    const runtime = createVenaryoRuntime(
      { ...config, maxInputBytes: 8192, maxConcurrent: 4, maxArtifacts: 8 },
      basename(process.execPath)
    )!;
    const open = await runtime.openSource(source);
    await expect(open.observe()).resolves.toBe(observation);
    expect(calls.createExact).toHaveBeenCalledWith(
      expect.objectContaining({
        ffprobePath: process.execPath,
        maxConcurrent: 2,
        maxInputBytes: 8192,
      })
    );
    await runtime.close();
  });

  it('keeps processing unavailable with missing executables or below the probe budget floor', () => {
    for (const path of [
      './private/not-for-logs',
      '/private/not-for-logs',
      dirname(process.execPath),
    ]) {
      expect(createVenaryoRuntime(config, path)).toBeUndefined();
      expect(
        createVenaryoRuntime({ ...config, ffmpegPath: path }, process.execPath)
      ).toBeUndefined();
    }
    expect(create({ ...config, maxInputBytes: 4095 })).toBeUndefined();
    expect(calls.createWorker).not.toHaveBeenCalled();
    expect(calls.createReader).not.toHaveBeenCalled();
    expect(calls.createExact).not.toHaveBeenCalled();
  });

  it('cancels and joins an in-flight probe on shutdown without using partial metadata', async () => {
    const runtime = create()!;
    const open = await runtime.openSource(source);
    const native = Promise.withResolvers<ExactSourceObservation>();
    calls.observe.mockReturnValueOnce(native.promise);
    const probe = open.observe();
    const signal = calls.observe.mock.calls[0][1] as AbortSignal;
    await expect(open.observe()).rejects.toMatchObject({
      code: 'source-in-use',
    });
    const done = runtime.close();
    const closed = vi.fn();
    void done.then(closed);
    await Promise.resolve();
    expect(signal.aborted).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    native.resolve(observation);
    await expect(probe).rejects.toMatchObject({ code: 'closed' });
    await done;
    expect(calls.start).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('admits a five GiB representation under the larger bounded input budget without reading the whole file', async () => {
    const runtime = create({
      ...config,
      maxInputBytes: 8 * 1024 ** 3,
      maxOutputBytes: 6 * 1024 ** 3,
    })!;
    const size = 5 * 1024 ** 3;
    calls.openProgressiveReader.mockResolvedValueOnce({
      size,
      open: calls.read,
    });
    const lease = await runtime.openSource(source);
    await lease.observe();
    expect(calls.createExact).toHaveBeenCalledWith(
      expect.objectContaining({ maxInputBytes: 24 * 1024 ** 2 })
    );
    expect(calls.read).not.toHaveBeenCalled();
    expect(calls.start).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('rejects oversized representations before exposing reads or starting work', async () => {
    const runtime = create({ ...config, maxInputBytes: 4096 })!;
    calls.openProgressiveReader.mockResolvedValueOnce({
      size: 4097,
      open: calls.read,
    });
    await expect(runtime.openSource(source)).rejects.toMatchObject({
      code: 'source-size-limit',
    });
    expect(calls.read).not.toHaveBeenCalled();
    expect(calls.start).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('cancels pending preparation, waits on both resource owners, and sanitizes close errors', async () => {
    const runtime = create(config)!;
    const pending = Promise.withResolvers<unknown>();
    const workerClosed = Promise.withResolvers<void>();
    calls.openProgressiveReader.mockReturnValue(pending.promise);
    calls.closeWorker.mockReturnValue(workerClosed.promise);
    calls.closeReader.mockRejectedValue(new Error(source.url));
    const preparation = runtime.openSource(source);
    const signal = calls.openProgressiveReader.mock.calls[0][1] as AbortSignal;
    const close = runtime.close();
    expect(runtime.close()).toBe(close);
    const settled = vi.fn();
    void close.catch(settled);
    await Promise.resolve();
    expect(signal.aborted).toBe(true);
    await expect(runtime.probe(source)).rejects.toMatchObject({
      code: 'closed',
    });
    pending.resolve({ size: 16, open: calls.read });
    await expect(preparation).rejects.toMatchObject({ code: 'closed' });
    expect(calls.closeReader).toHaveBeenCalledOnce();
    expect(calls.closeWorker).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    workerClosed.resolve();
    await expect(close).rejects.toThrow(/^Venaryo runtime: cleanup-failed$/);
  });
});

describe('exact managed admission in the runtime', () => {
  it('probes and launches against the inspected reader without reopening or generic health checks', async () => {
    const runtime = create()!;
    const reader = { size: 16, open: calls.read };
    calls.inspectProgressiveOpening.mockResolvedValue({
      kind: 'opened',
      reader,
    });
    try {
      const owner = new AbortController();
      const lease = (await runtime.inspectSource(source, owner.signal))!;
      const { signal, leaseSignal } =
        calls.inspectProgressiveOpening.mock.calls[0][1];
      expect(signal).toBe(leaseSignal);
      expect(calls.inspectProgressiveOpening).toHaveBeenCalledExactlyOnceWith(
        source,
        {
          signal: expect.any(AbortSignal),
          leaseSignal: expect.any(AbortSignal),
        }
      );
      await lease.observe(owner.signal);
      const observed = calls.observe.mock.calls[0][0] as ProgressiveHttpReader;
      lease.start(plan, owner.signal, { expiresAt: 240 });
      expect(calls.start.mock.calls[0][0].reader).toBe(observed);
      expect(calls.openProgressiveReader).not.toHaveBeenCalled();
      expect(calls.probe).not.toHaveBeenCalled();
      owner.abort();
      expect(signal.aborted).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('keeps an inconclusive opening from creating a lease, exact probe, or worker', async () => {
    const runtime = create()!;
    calls.inspectProgressiveOpening.mockResolvedValue({
      kind: 'inconclusive',
      reason: 'invalid-range',
    });
    try {
      expect(await runtime.inspectSource(source)).toBeUndefined();
      expect(calls.inspectProgressiveOpening).toHaveBeenCalledOnce();
      expect(calls.openProgressiveReader).not.toHaveBeenCalled();
      expect(calls.observe).not.toHaveBeenCalled();
      expect(calls.start).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });
});

describe('bounded sequential playback fallback', () => {
  it('uses one sequential representation only for named public playback and unlocks it at worker start', async () => {
    const runtime = createVenaryoRuntime(
      { ...config, origins: [] },
      process.execPath,
      undefined,
      'https://player.example.com'
    )!;
    const publicSource = { ...source, credentialScope: 'public-direct' };
    const enablePlayback = vi.fn();
    const close = vi.fn(async () => {});
    calls.openProgressiveReader.mockRejectedValueOnce(
      new calls.HttpSourceError('range-ignored')
    );
    calls.openSequentialReader.mockResolvedValueOnce({
      size: 16,
      open: calls.read,
      enablePlayback,
      close,
    });
    const lease = await runtime.openSource(publicSource);
    expect(calls.openSequentialReader).toHaveBeenCalledWith(publicSource, {
      signal: expect.any(AbortSignal),
      maxBytes: config.maxInputBytes,
      probeBytes: 24 * 1024 ** 2,
      reservedOutputBytes: config.maxOutputBytes * config.maxArtifacts,
    });
    expect(enablePlayback).not.toHaveBeenCalled();
    await lease.observe();
    expect(enablePlayback).not.toHaveBeenCalled();
    calls.start.mockReturnValueOnce({ done: Promise.resolve() });
    lease.start(plan);
    expect(enablePlayback).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
    calls.inspectProgressiveOpening.mockResolvedValueOnce({
      kind: 'inconclusive',
      reason: 'missing-validator',
    });
    expect(await runtime.inspectSource(publicSource)).toBeUndefined();
    expect(calls.openSequentialReader).toHaveBeenCalledOnce();
    await runtime.close();
  });

  it('never retries access errors or non-public scopes through the sequential lane', async () => {
    const runtime = createVenaryoRuntime(
      config,
      process.execPath,
      undefined,
      'https://player.example.com'
    )!;
    const error = new calls.HttpSourceError('access-denied');
    calls.openProgressiveReader.mockRejectedValueOnce(error);
    await expect(
      runtime.openSource({ ...source, credentialScope: 'public-direct' })
    ).rejects.toBe(error);
    const ignored = new calls.HttpSourceError('range-ignored');
    calls.openProgressiveReader.mockRejectedValueOnce(ignored);
    await expect(runtime.openSource(source)).rejects.toBe(ignored);
    expect(calls.openSequentialReader).not.toHaveBeenCalled();
    await runtime.close();
  });
});
