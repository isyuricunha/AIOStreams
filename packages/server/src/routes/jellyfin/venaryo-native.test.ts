import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { playerOrigin, publicGrant, privateGrant } = vi.hoisted(() => {
  const playerOrigin = 'https://player.example.test';
  return {
    playerOrigin,
    publicGrant: {
      principalScope: 'fixture-profile',
      credentialScope: 'public-direct',
      origin: 'https://media.example.test',
    },
    privateGrant: {
      principalScope: 'fixture-profile',
      credentialScope: 'private-sidecar',
      origin: playerOrigin,
    },
  };
});
const harness = vi.hoisted(() => ({
  playbackLog: vi.fn(),
  exactError: class extends Error {
    constructor(
      readonly code: string,
      readonly httpReason?: string,
      readonly httpPolicyDetail?: string,
      readonly httpStatus?: number
    ) {
      super('fixture probe error');
    }
  },
  runtimeError: class extends Error {
    constructor(readonly code: string) {
      super('fixture runtime error');
    }
  },
  httpError: class extends Error {
    constructor(
      readonly reason: string,
      readonly policyDetail?: string,
      readonly httpStatus?: number
    ) {
      super('fixture sensitive URL');
    }
  },
  config: {
    jellyfin: { enabled: true },
    bootstrap: {
      baseUrl: playerOrigin,
      venaryoPrivateMediaHeaders: false,
      venaryoPlayback: {
        enabled: false,
        maxArtifacts: 4,
        maxConcurrent: 2,
        origins: [publicGrant],
      },
      venaryoAutoMediatedSelectionEnabled: false,
      venaryoSoftwareTranscode: { modes: [] as string[], maxConcurrent: 1 },
    },
    mediaInfo: { ffprobePath: 'ffprobe' },
  },
  createRuntime: vi.fn(),
  closeRuntime: vi.fn(async () => {}),
  createHls: vi.fn(),
  router: vi.fn(),
  close: vi.fn(async () => {}),
  authenticate: vi.fn(),
  readToken: vi.fn(),
  isAuthorizationRevisionCurrent: vi.fn(),
  decode: vi.fn(),
  resolve: vi.fn(),
  resolveLeading: vi.fn(),
  prepareRanked: vi.fn(),
  sourceUrl: vi.fn(),
  baselinePlan: vi.fn(),
  directPlan: vi.fn(),
  audioEligibility: vi.fn(),
  audioPlan: vi.fn(),
  videoEligibility: vi.fn(),
  videoPlan: vi.fn(),
}));
vi.mock('@aiostreams/core', () => ({
  config: harness.config,
  HttpSourceError: harness.httpError,
  ExactSourceProbeError: harness.exactError,
  PLAYBACK_MEMO_TTL: 4 * 60 * 60,
  createLogger: () => ({
    info: harness.playbackLog,
    warn: harness.playbackLog,
  }),
  TICKS_PER_MS: 10000,
  readToken: harness.readToken,
  UserRepository: {
    isAuthorizationRevisionCurrent: harness.isAuthorizationRevisionCurrent,
  },
  preparePlaybackAttempts: harness.prepareRanked,
  allSourcesOf: vi.fn(),
}));
vi.mock('./venaryo-runtime.js', () => ({
  createVenaryoRuntime: harness.createRuntime,
  VenaryoRuntimeError: harness.runtimeError,
}));
vi.mock('./venaryo-hls-router.js', () => ({
  createVenaryoHlsRouter: harness.createHls,
}));
vi.mock('./context.js', () => ({
  venaryoFreshContext: harness.authenticate,
  venaryoRequestBearer: vi.fn(),
}));
vi.mock('./items.js', () => ({ decodeForRequest: harness.decode }));
vi.mock('./resolve.js', () => ({
  resolveVenaryoLeadingSource: harness.resolveLeading,
  resolveVenaryoSource: harness.resolve,
}));
vi.mock('./venaryo-native-policy.js', () => ({
  VENARYO_PUBLIC_CREDENTIAL_SCOPE: 'public-direct',
  publicVenaryoSource: harness.sourceUrl,
  venaryoInitialPlan: harness.baselinePlan,
  venaryoDirectRelayPlan: harness.directPlan,
  venaryoAutomaticRemuxClient: () => true,
  venaryoAudioOnlyRequest: harness.audioEligibility,
  venaryoAudioOnlyPlan: harness.audioPlan,
  venaryoVideoEncodeRequest: harness.videoEligibility,
  venaryoVideoEncodePlan: harness.videoPlan,
}));

import {
  advertisesVenaryoAutomaticMediated,
  advertisesVenaryoPlayback,
  closeVenaryoPlayback,
  initializeVenaryoPlayback,
  venaryoPlaybackRouter,
} from './venaryo-native.js';

function request(
  client = 'AIOStreams Web',
  secure = true,
  principal = 'fixture-profile',
  headers: Record<string, string> = {},
  apiKey: string | null = null
) {
  return {
    jf: { apiKey, userId: principal, client: { name: client } },
    secure,
    baseUrl: '/jellyfin',
    get: (name: string) => {
      if (name in headers) return headers[name];
      if (name === 'Host') return 'player.example.test';
      if (name === 'Sec-Fetch-Site') return 'same-origin';
      return undefined;
    },
  } as unknown as Request;
}

afterEach(async () => {
  await closeVenaryoPlayback();
  harness.config.bootstrap.venaryoPlayback.enabled = false;
  harness.config.bootstrap.venaryoPlayback.origins = [publicGrant];
  harness.config.bootstrap.baseUrl = playerOrigin;
  harness.config.bootstrap.venaryoPrivateMediaHeaders = false;
  harness.config.bootstrap.venaryoAutoMediatedSelectionEnabled = false;
  harness.playbackLog.mockReset();
  harness.createRuntime.mockReset();
  harness.createHls.mockReset();
  harness.router.mockReset();
  harness.closeRuntime.mockClear();
  harness.close.mockClear();
  harness.config.bootstrap.venaryoSoftwareTranscode.modes = [];
  harness.authenticate.mockReset();
  harness.readToken.mockReset();
  harness.isAuthorizationRevisionCurrent.mockReset();
  harness.decode.mockReset();
  harness.resolve.mockReset();
  harness.resolveLeading.mockReset();
  harness.prepareRanked.mockReset();
  harness.sourceUrl.mockReset();
  harness.baselinePlan.mockReset();
  harness.directPlan.mockReset();
  harness.audioEligibility.mockReset();
  harness.audioPlan.mockReset();
  harness.videoEligibility.mockReset();
  harness.videoPlan.mockReset();
});

describe('native Venaryo route gating', () => {
  it('does not initialize or mount a runtime by default or for an insecure configured origin', () => {
    initializeVenaryoPlayback();
    expect(harness.createRuntime).not.toHaveBeenCalled();
    expect(advertisesVenaryoPlayback(request())).toBe(false);
    harness.config.bootstrap.venaryoPlayback.enabled = true;
    harness.config.bootstrap.baseUrl = 'http://player.example.test';
    initializeVenaryoPlayback();
    expect(harness.createRuntime).not.toHaveBeenCalled();
    const next = vi.fn();
    venaryoPlaybackRouter(request(), {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(harness.router).not.toHaveBeenCalled();
  });

  it('does not mount or advertise if the exact worker/probe runtime is unavailable', () => {
    harness.config.bootstrap.venaryoPlayback.enabled = true;
    harness.createRuntime.mockReturnValue(undefined);
    initializeVenaryoPlayback();
    expect(harness.createRuntime).toHaveBeenCalledOnce();
    expect(harness.createHls).not.toHaveBeenCalled();
    expect(advertisesVenaryoPlayback(request())).toBe(false);
  });

  it('advertises to authenticated first-party HTTPS viewers without static grants and tears down', async () => {
    harness.config.bootstrap.venaryoPlayback.enabled = true;
    harness.createRuntime.mockReturnValue({ close: harness.closeRuntime });
    harness.createHls.mockReturnValue({
      router: harness.router,
      close: harness.close,
    });
    initializeVenaryoPlayback();
    expect(advertisesVenaryoPlayback(request())).toBe(true);
    expect(advertisesVenaryoPlayback(request('Jellyfin for Android'))).toBe(
      false
    );
    expect(advertisesVenaryoPlayback(request('AIOStreams Web', false))).toBe(
      false
    );
    expect(
      advertisesVenaryoPlayback(
        request('AIOStreams Web', true, 'another-viewer')
      )
    ).toBe(true);
    const next = vi.fn();
    venaryoPlaybackRouter(request(), {} as Response, next);
    expect(harness.router).toHaveBeenCalledOnce();
    await closeVenaryoPlayback();
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.closeRuntime).toHaveBeenCalledOnce();
    expect(advertisesVenaryoPlayback(request())).toBe(false);
  });
  it('advertises public processing independently of private grants and preserves browser authentication gates', () => {
    const bootstrap = harness.config.bootstrap;
    bootstrap.venaryoPlayback.enabled = true;
    bootstrap.venaryoPlayback.origins = [privateGrant];
    bootstrap.venaryoPrivateMediaHeaders = true;
    bootstrap.venaryoAutoMediatedSelectionEnabled = true;
    harness.createRuntime.mockReturnValue({
      inspectSource: vi.fn(),
      close: harness.closeRuntime,
    });
    harness.createHls.mockReturnValue({ close: harness.close });
    initializeVenaryoPlayback();
    expect(advertisesVenaryoPlayback(request())).toBe(true);
    expect(advertisesVenaryoAutomaticMediated(request())).toBe(true);
    for (const req of [
      request('Jellyfin for Android'),
      request('AIOStreams Web', false),
      request('AIOStreams Web', true, 'fixture-profile', {
        Origin: 'https://different.example.test',
      }),
      request('AIOStreams Web', true, 'fixture-profile', {
        Host: 'different.example.test',
      }),
      request('AIOStreams Web', true, 'fixture-profile', {
        'Sec-Fetch-Site': 'cross-site',
      }),
      request('AIOStreams Web', true, 'fixture-profile', {}, 'fixture-api-key'),
    ]) {
      expect(advertisesVenaryoPlayback(req)).toBe(false);
      expect(advertisesVenaryoAutomaticMediated(req)).toBe(false);
    }
  });

  it('mounts public processing with no static origins, but does not enable the private transport without its explicit configuration', async () => {
    const bootstrap = harness.config.bootstrap;
    bootstrap.venaryoPlayback.enabled = true;
    bootstrap.venaryoAutoMediatedSelectionEnabled = true;
    bootstrap.venaryoPlayback.origins = [];
    harness.createRuntime.mockReturnValue({
      inspectSource: vi.fn(),
      close: harness.closeRuntime,
    });
    harness.createHls.mockReturnValue({ close: harness.close });
    initializeVenaryoPlayback();
    expect(harness.createRuntime).toHaveBeenCalledExactlyOnceWith(
      bootstrap.venaryoPlayback,
      'ffprobe',
      undefined,
      playerOrigin
    );
    expect(advertisesVenaryoPlayback(request())).toBe(true);
    expect(advertisesVenaryoAutomaticMediated(request())).toBe(true);
    expect(advertisesVenaryoPlayback(request('AIOStreams Web', true, ''))).toBe(
      false
    );
    await closeVenaryoPlayback();
    bootstrap.venaryoPlayback.origins = [privateGrant];
    initializeVenaryoPlayback();
    expect(harness.createRuntime).toHaveBeenLastCalledWith(
      bootstrap.venaryoPlayback,
      'ffprobe',
      undefined,
      playerOrigin
    );
  });

  it('keeps automatic playback off without its separate opt-in for a private viewer', () => {
    const bootstrap = harness.config.bootstrap;
    bootstrap.venaryoPlayback.enabled = true;
    bootstrap.venaryoPlayback.origins = [privateGrant];
    bootstrap.venaryoPrivateMediaHeaders = true;
    harness.createRuntime.mockReturnValue({
      inspectSource: vi.fn(),
      close: harness.closeRuntime,
    });
    harness.createHls.mockReturnValue({ close: harness.close });
    initializeVenaryoPlayback();
    expect(advertisesVenaryoPlayback(request())).toBe(true);
    expect(advertisesVenaryoAutomaticMediated(request())).toBe(false);
  });
});

const target = { itemId: 'a1'.repeat(16), sourceId: 'a6'.repeat(16) };
const snd = {
  mode: 'audio-only',
  container: 'mpegts',
  video: { index: 0, action: 'copy', codec: 'h264' },
  audio: { index: 1, action: 'encode', codec: 'aac' },
};

function configureNativeFixture(modes: string[]) {
  const lease = {
    observe: vi.fn(async () => ({
      format: 'matroska',
      tracks: [{ type: 'video' }, { type: 'audio' }],
    })),
    relay: vi.fn(() => ({ size: 100, open: vi.fn() })),
    softwareCandidate: vi.fn(async () => ({ plan: snd })),
    start: vi.fn<
      (...args: unknown[]) => { ready: Promise<void>; done: Promise<void> }
    >(() => ({ ready: Promise.resolve(), done: Promise.resolve() })),
  };
  harness.config.bootstrap.venaryoPlayback.enabled = true;
  harness.config.bootstrap.venaryoSoftwareTranscode.modes = modes;
  harness.createRuntime.mockReturnValue({
    close: harness.closeRuntime,
    openSource: vi.fn(async () => lease),
  });
  harness.createHls.mockReturnValue({
    router: harness.router,
    close: harness.close,
  });
  harness.decode.mockResolvedValue({
    kind: 'descriptor',
    descriptor: { k: 'movie' },
  });
  harness.resolve.mockResolvedValue({
    name: 'test-owned media',
    msid: target.sourceId,
    extension: { addon: 'fixture-private-addon' },
  });
  harness.sourceUrl.mockReturnValue('https://media.example.test/fixture.mkv');
  harness.audioEligibility.mockReturnValue({
    videoStreamIndex: 0,
    audioStreamIndex: 1,
  });
  harness.audioPlan.mockReturnValue(snd);
  initializeVenaryoPlayback();
  const { prepareExactSource } = harness.createHls.mock.calls[0][0] as {
    prepareExactSource: (
      proof: { snapshot?: { userId: string } },
      input: {
        target: typeof target;
        deviceProfile: {};
        audioStreamIndex?: number;
        directRelay?: true | 'prefer';
        audioRepair?: true;
      },
      signal: AbortSignal
    ) => Promise<
      { start: (signal: AbortSignal, expiresAt: number) => unknown } | undefined
    >;
  };
  const prepare = (
    signal: AbortSignal = new AbortController().signal,
    authorized = true,
    directRelay?: true | 'prefer',
    audioRepair?: true
  ) =>
    prepareExactSource(
      { snapshot: authorized ? { userId: 'fixture-profile' } : undefined },
      {
        target,
        deviceProfile: {},
        ...(audioRepair ? { audioRepair } : { audioStreamIndex: 1 }),
        ...(directRelay && { directRelay }),
      },
      signal
    );
  return { prepare, lease };
}

describe('named Venaryo prepare diagnostics', () => {
  it('reports the exact probe stage and safe policy evidence', async () => {
    const { prepare, lease } = configureNativeFixture([]);
    const error = new harness.exactError(
      'input-read',
      'not-authorized',
      'dns-nonpublic'
    );
    lease.observe.mockRejectedValueOnce(error);
    await expect(prepare()).rejects.toBe(error);
    expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reason: 'mediated-http-not-authorized',
        stage: 'probe',
        probeCode: 'input-read',
        policyDetail: 'dns-nonpublic',
        result: 'failed',
      }),
      'Venaryo playback'
    );
  });

  it('reports an actually observed upstream HTTP status without exposing the error message', async () => {
    const { prepare, lease } = configureNativeFixture([]);
    const error = new harness.httpError('access-denied', undefined, 403);
    lease.observe.mockRejectedValueOnce(error);
    await expect(prepare()).rejects.toBe(error);
    expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reason: 'mediated-http-access-denied',
        stage: 'probe',
        httpStatus: 403,
      }),
      'Venaryo playback'
    );
    expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toContain(
      'fixture sensitive URL'
    );
  });

  it('chooses relay or conversion from one exact observation, retaining relay-only refusal', async () => {
    const { prepare, lease } = configureNativeFixture([]);
    harness.directPlan.mockReturnValueOnce('mp4');
    expect(await prepare(undefined, true, 'prefer')).toMatchObject({
      container: 'mp4',
      direct: { size: 100 },
    });
    expect(lease.observe).toHaveBeenCalledOnce();
    expect(lease.relay).toHaveBeenCalledOnce();
    expect(harness.baselinePlan).not.toHaveBeenCalled();
    lease.observe.mockClear();
    harness.resolve.mockClear();
    harness.baselinePlan.mockReturnValue({ ...snd, mode: 'remux' });
    expect(await prepare(undefined, true, 'prefer')).toMatchObject({
      container: 'mpegts',
    });
    expect(harness.resolve).toHaveBeenCalledOnce();
    expect(lease.observe).toHaveBeenCalledOnce();
    expect(harness.baselinePlan).toHaveBeenCalledWith(
      expect.anything(),
      { DirectPlayProfiles: [] },
      1
    );
    harness.baselinePlan.mockClear();
    expect(await prepare(undefined, true, true)).toBeUndefined();
    expect(harness.baselinePlan).not.toHaveBeenCalled();
  });

  it('is silent without an authorized snapshot and does not resolve the target', async () => {
    const { prepare, lease } = configureNativeFixture([]);
    expect(await prepare(undefined, false)).toBeUndefined();
    expect(harness.decode).not.toHaveBeenCalled();
    expect(lease.observe).not.toHaveBeenCalled();
    expect(harness.playbackLog).not.toHaveBeenCalled();
  });

  it('does not log an unresolved caller-supplied source ID', async () => {
    const { prepare, lease } = configureNativeFixture([]);
    harness.resolve.mockResolvedValueOnce(undefined);
    expect(await prepare()).toBeUndefined();
    expect(lease.observe).not.toHaveBeenCalled();
    expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mode: 'unknown',
        reason: 'mediated-source-unavailable',
        result: 'unavailable',
        source: null,
      }),
      'Venaryo playback'
    );
    expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toContain(
      target.sourceId
    );
  });

  it('passes only freshly resolved public HTTPS request headers to the worker', async () => {
    const { prepare } = configureNativeFixture([]);
    const headers = {
      Authorization: 'Bearer fixture-only',
      Referer: 'https://provider.example.test',
    };
    harness.resolve.mockResolvedValueOnce({
      msid: target.sourceId,
      extension: { addon: 'fixture' },
      needs: 'headers',
      requestHeaders: headers,
    });
    await prepare();
    const runtime = harness.createRuntime.mock.results[0].value;
    expect(runtime.openSource).toHaveBeenCalledExactlyOnceWith(
      {
        principalScope: 'fixture-profile',
        credentialScope: 'public-direct',
        url: 'https://media.example.test/fixture.mkv',
        headers,
      },
      expect.any(AbortSignal)
    );
    expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toContain(
      'fixture-only'
    );
  });

  it('logs a resolved but incompatible source before a worker is started', async () => {
    const { prepare, lease } = configureNativeFixture(['audio-only']);
    harness.audioPlan.mockReturnValue(undefined);
    expect(await prepare()).toBeUndefined();
    expect(lease.observe).toHaveBeenCalledOnce();
    expect(lease.start).not.toHaveBeenCalled();
    expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mode: 'unknown',
        reason: 'mediated-no-plan',
        stage: 'plan',
        planDetail: 'software-plan-unavailable',
        result: 'unavailable',
        source: expect.stringMatching(/^[0-9a-f]{16}$/),
      }),
      'Venaryo playback'
    );
    expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toMatch(
      /fixture-private-addon|media\.example/
    );
  });

  it.each([
    'range-ignored',
    'missing-validator',
    'access-denied',
    'error-document',
    'timeout',
  ] as const)(
    'logs typed HTTP admission failure without leaking a URL (%s)',
    async (reason) => {
      const { prepare, lease } = configureNativeFixture([]);
      const raw = new harness.httpError(reason);
      lease.observe.mockRejectedValueOnce(raw);
      await expect(prepare()).rejects.toBe(raw);
      expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          reason: `mediated-http-${reason}`,
          result: 'failed',
        }),
        'Venaryo playback'
      );
      expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toContain(
        'fixture sensitive URL'
      );
    }
  );

  it.each([
    'changed',
    'tls-untrusted',
    'tls-expired',
    'tls-identity',
    'tls-invalid',
  ])(
    'logs the sanitized HTTP reason preserved by exact source probing: %s',
    async (reason) => {
      const { prepare, lease } = configureNativeFixture([]);
      const raw = new harness.exactError('input-read', reason);
      lease.observe.mockRejectedValueOnce(raw);
      await expect(prepare()).rejects.toBe(raw);
      expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          reason: `mediated-http-${reason}`,
          result: 'failed',
        }),
        'Venaryo playback'
      );
    }
  );

  it.each([false, true])(
    'distinguishes failed probe from cancelled probe (cancelled: %s)',
    async (cancelled) => {
      const { prepare, lease } = configureNativeFixture([]);
      const controller = new AbortController();
      const raw = new Error(
        'https://fixture.invalid/signed?signature=dont-log-origin-error'
      );
      lease.observe.mockImplementationOnce(async () => {
        if (cancelled) controller.abort(raw);
        throw raw;
      });
      await expect(prepare(controller.signal)).rejects.toBe(raw);
      expect(lease.start).not.toHaveBeenCalled();
      expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          mode: 'unknown',
          reason: cancelled
            ? 'mediated-prepare-cancelled'
            : 'mediated-prepare-error',
          result: cancelled ? 'cancelled' : 'failed',
        }),
        'Venaryo playback'
      );
      expect(JSON.stringify(harness.playbackLog.mock.calls)).not.toContain(
        'dont-log-origin-error'
      );
    }
  );
});

describe('native Venaryo software activation and capacity', () => {
  it.each([
    { modes: [] },
    { modes: ['video-only'] },
    { modes: ['full'] },
    { modes: ['video-only', 'full'] },
  ])(
    'does not use software discovery when audio-only is not explicitly enabled: %j',
    async ({ modes }) => {
      const { prepare, lease } = configureNativeFixture(modes);
      expect(await prepare()).toBeUndefined();
      expect(harness.audioEligibility).not.toHaveBeenCalled();
      expect(lease.softwareCandidate).not.toHaveBeenCalled();
      expect(lease.start).not.toHaveBeenCalled();
    }
  );

  it('does not discover or encumber remux, even with audio-only enabled', async () => {
    const { prepare, lease } = configureNativeFixture(['audio-only']);
    const remux = { ...snd, mode: 'remux', audio: null };
    harness.baselinePlan.mockReturnValue(remux);
    const prepared = await prepare();
    expect(prepared).toBeDefined();
    expect(lease.softwareCandidate).not.toHaveBeenCalled();
    expect(lease.start).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    expect(harness.playbackLog).not.toHaveBeenCalled();
    prepared!.start!(signal, 123);
    expect(lease.start).toHaveBeenCalledWith(remux, signal, { expiresAt: 123 });
    await Promise.resolve();
    const events = harness.playbackLog.mock.calls.map(([record]) => record);
    expect(
      events.map(({ mode, reason, result }) => ({ mode, reason, result }))
    ).toEqual([
      { mode: 'remux', reason: 'device-compatible-remux', result: 'attempted' },
      {
        mode: 'remux',
        reason: 'device-compatible-remux',
        result: 'playlist-ready',
      },
      { mode: 'remux', reason: 'device-compatible-remux', result: 'packaged' },
    ]);
    expect(new Set(events.map(({ attemptId }) => attemptId)).size).toBe(1);
    expect(JSON.stringify(events)).not.toContain(target.sourceId);
    expect(JSON.stringify(events)).not.toContain('fixture-private-addon');
  });

  it('uses only one running software job but releases on worker completion or failure', async () => {
    const { prepare, lease } = configureNativeFixture(['audio-only', 'full']);
    const jobs = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    for (const job of jobs)
      lease.start.mockReturnValueOnce({
        ready: Promise.resolve(),
        done: job.promise,
      });
    const first = (await prepare())!;
    const second = (await prepare())!;
    const third = (await prepare())!;
    expect(lease.start).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    first.start!(signal, 123);
    expect(lease.start).toHaveBeenCalledExactlyOnceWith(snd, signal, {
      expiresAt: 123,
    });
    expect(() => second.start!(signal, 124)).toThrow(
      'software encoding is busy'
    );
    jobs[0].resolve();
    await jobs[0].promise;
    second.start!(signal, 124);
    expect(() => third.start!(signal, 125)).toThrow(
      'software encoding is busy'
    );
    jobs[1].reject(new Error('fixture failure'));
    await jobs[1].promise.catch(() => {});
    expect(() => third.start!(signal, 125)).not.toThrow();
    jobs[2].resolve();
    await jobs[2].promise;
    expect(lease.start).toHaveBeenCalledTimes(3);
  });

  it('returns the software slot if the aggregate runtime rejects a launch', async () => {
    const { prepare, lease } = configureNativeFixture(['audio-only']);
    const first = (await prepare())!;
    const next = (await prepare())!;
    lease.start.mockImplementationOnce(() => {
      throw new Error('aggregate busy');
    });
    lease.start.mockReturnValueOnce({
      ready: Promise.resolve(),
      done: Promise.resolve(),
    });
    const signal = new AbortController().signal;
    expect(() => first.start!(signal, 123)).toThrow('aggregate busy');
    expect(() => next.start!(signal, 124)).not.toThrow();
  });
});

describe('video conversion honors exact resulting mode', () => {
  const indexes = { videoStreamIndex: 0, audioStreamIndex: 1 };
  const videoOnly = {
    mode: 'video-only',
    container: 'mpegts',
    video: { index: 0, action: 'encode', codec: 'h264' },
    audio: { index: 1, action: 'copy', codec: 'aac' },
  };
  const full = {
    ...videoOnly,
    mode: 'full',
    audio: { ...videoOnly.audio, action: 'encode' },
  };

  it('never treats two configured singleton modes as approval to encode both lanes', async () => {
    const { prepare, lease } = configureNativeFixture([
      'audio-only',
      'video-only',
    ]);
    harness.audioEligibility.mockReturnValue(undefined);
    harness.videoEligibility.mockImplementation((mode) =>
      mode === 'full' ? indexes : undefined
    );
    expect(await prepare()).toBeUndefined();
    expect(harness.videoEligibility.mock.calls.map(([mode]) => mode)).toEqual([
      'video-only',
    ]);
    expect(lease.softwareCandidate).not.toHaveBeenCalled();
    expect(lease.start).not.toHaveBeenCalled();
  });

  it.each([{ plan: videoOnly }, { plan: full }])(
    'launches only the independently allowed resulting mode: $plan.mode',
    async ({ plan }) => {
      const { prepare, lease } = configureNativeFixture([plan.mode]);
      harness.videoEligibility.mockImplementation((mode) =>
        mode === plan.mode ? indexes : undefined
      );
      const binaryCandidate = { plan };
      lease.softwareCandidate.mockResolvedValue(binaryCandidate);
      harness.videoPlan.mockImplementation((mode, request, candidate) =>
        mode === plan.mode &&
        request === indexes &&
        candidate === binaryCandidate
          ? plan
          : undefined
      );
      lease.start.mockReturnValue({
        ready: Promise.resolve(),
        done: Promise.resolve(),
      });
      const signal = new AbortController().signal;
      const prepared = await prepare(signal);
      expect(prepared).toBeDefined();
      expect(lease.softwareCandidate).toHaveBeenCalledExactlyOnceWith(
        indexes,
        signal
      );
      expect(lease.start).not.toHaveBeenCalled();
      prepared!.start!(signal, 121);
      expect(lease.start).toHaveBeenCalledExactlyOnceWith(plan, signal, {
        expiresAt: 121,
      });
    }
  );

  it('shares the one software slot across different planned lanes', async () => {
    const { prepare, lease } = configureNativeFixture([
      'audio-only',
      'video-only',
    ]);
    const audio = (await prepare())!;
    harness.audioEligibility.mockReturnValue(undefined);
    harness.videoEligibility.mockReturnValue(indexes);
    lease.softwareCandidate.mockResolvedValue({ plan: videoOnly });
    harness.videoPlan.mockReturnValue(videoOnly);
    const video = (await prepare())!;
    const running = Promise.withResolvers<void>();
    lease.start.mockReturnValueOnce({
      ready: Promise.resolve(),
      done: running.promise,
    });
    lease.start.mockReturnValueOnce({
      ready: Promise.resolve(),
      done: Promise.resolve(),
    });
    const signal = new AbortController().signal;
    audio.start!(signal, 121);
    expect(() => video.start!(signal, 121)).toThrow(
      'software encoding is busy'
    );
    running.resolve();
    await running.promise;
    expect(() => video.start!(signal, 121)).not.toThrow();
  });
});

it('declines an unnamed episode without resolving or opening it, but still prepares a named episode', async () => {
  harness.config.bootstrap.venaryoPlayback.enabled = true;
  harness.config.bootstrap.venaryoAutoMediatedSelectionEnabled = true;
  const lease = { observe: vi.fn(async () => ({})), start: vi.fn() };
  const inspectSource = vi.fn();
  const openSource = vi.fn(async () => lease);
  harness.createRuntime.mockReturnValue({
    close: harness.closeRuntime,
    inspectSource,
    openSource,
  });
  harness.createHls.mockReturnValue({
    router: harness.router,
    close: harness.close,
  });
  const descriptor = {
    k: 'episode',
    t: 'series',
    i: 'tt0000001',
    v: 'tt0000001:1:1',
    s: 1,
    e: 1,
  };
  harness.decode.mockResolvedValue({ kind: 'descriptor', descriptor });
  harness.resolve.mockResolvedValue({ msid: target.sourceId, extension: {} });
  harness.sourceUrl.mockReturnValue('https://media.example.test/fixture.mkv');
  harness.baselinePlan.mockReturnValue({ ...snd, mode: 'remux' });
  initializeVenaryoPlayback();
  expect(advertisesVenaryoAutomaticMediated(request())).toBe(true);
  const armed = harness.createHls.mock.calls[0][0];
  const signal = new AbortController().signal;
  const proof = {
    owner: { uuid: 'fixture-config', profile: { id: 'viewer' } },
    snapshot: { userId: 'fixture-profile' },
    revision: 'fixture-revision',
  };
  await expect(
    armed.prepareAutomatic(
      proof,
      { itemId: target.itemId, deviceProfile: {} },
      signal
    )
  ).resolves.toBeUndefined();
  expect(harness.resolveLeading).not.toHaveBeenCalled();
  expect(harness.prepareRanked).not.toHaveBeenCalled();
  expect(inspectSource).not.toHaveBeenCalled();
  expect(openSource).not.toHaveBeenCalled();
  await expect(
    armed.prepareExactSource(proof, { target, deviceProfile: {} }, signal)
  ).resolves.toMatchObject({ target, container: 'mpegts' });
  expect(harness.resolve).toHaveBeenCalledExactlyOnceWith(
    proof.snapshot,
    descriptor,
    target.itemId,
    target.sourceId,
    signal
  );
  expect(inspectSource).not.toHaveBeenCalled();
  expect(openSource).toHaveBeenCalledOnce();
  expect(lease.start).not.toHaveBeenCalled();
});

it('prepares an automatic candidate with its exact private grant and no public credentials', async () => {
  const bootstrap = harness.config.bootstrap;
  bootstrap.venaryoPlayback.enabled = true;
  bootstrap.venaryoPlayback.origins = [
    privateGrant,
    { ...publicGrant, principalScope: 'other-viewer' },
  ];
  bootstrap.venaryoPrivateMediaHeaders = true;
  bootstrap.venaryoAutoMediatedSelectionEnabled = true;
  const lease = {
    observe: vi.fn(async () => ({
      durationSeconds: 500,
      tracks: [
        { type: 'video', index: 0, width: 1280, height: 720 },
        { type: 'audio', index: 1, channels: 2 },
      ],
    })),
    start: vi.fn(),
  };
  const inspectSource = vi.fn(async () => lease);
  harness.createRuntime.mockReturnValue({
    close: harness.closeRuntime,
    inspectSource,
  });
  harness.createHls.mockReturnValue({ close: harness.close });
  harness.decode.mockResolvedValue({
    kind: 'descriptor',
    descriptor: { k: 'movie' },
  });
  harness.resolveLeading.mockResolvedValue({
    msid: target.sourceId,
    subtitles: [],
  });
  harness.baselinePlan.mockReturnValue({ ...snd, mode: 'remux' });
  harness.prepareRanked.mockImplementation(
    async (candidates, { probe, signal }) => {
      await probe(candidates[0], signal);
      return { reason: 'settled', candidates };
    }
  );
  const owner = {
    uuid: 'fixture-config',
    profile: { id: 'viewer' },
    token: 'fixture-bearer',
    apiKey: null,
  };
  harness.readToken.mockReturnValue({
    u: owner.uuid,
    k: owner.profile.id,
    s: 'fixture-active-session',
  });
  harness.isAuthorizationRevisionCurrent.mockResolvedValue(true);
  initializeVenaryoPlayback();
  const armed = harness.createHls.mock.calls[0][0];
  const signal = new AbortController().signal;
  const proof = {
    owner,
    snapshot: { userId: 'fixture-profile' },
    revision: 'fixture-revision',
  };
  const input = { itemId: target.itemId, deviceProfile: {} };
  harness.resolveLeading.mockResolvedValueOnce({
    msid: target.sourceId,
    subtitles: [],
    needs: 'headers',
    requestHeaders: { Referer: 'https://provider.example.test' },
  });
  harness.sourceUrl.mockReturnValue(
    publicGrant.origin + '/header-dependent.mp4'
  );
  await expect(
    armed.prepareAutomatic(proof, input, signal)
  ).resolves.toBeUndefined();
  expect(inspectSource).not.toHaveBeenCalled();

  harness.sourceUrl.mockReturnValue(
    publicGrant.origin + '/fixture.mp4?signature=fixture'
  );
  const publicPrepared = await armed.prepareAutomatic(proof, input, signal);
  expect(publicPrepared).toMatchObject({ target, container: 'mpegts' });
  expect(inspectSource).toHaveBeenCalledExactlyOnceWith(
    {
      principalScope: proof.snapshot.userId,
      credentialScope: 'public-direct',
      url: publicGrant.origin + '/fixture.mp4?signature=fixture',
    },
    expect.any(AbortSignal)
  );
  await publicPrepared.release();
  inspectSource.mockClear();

  // A different viewer's private grant does not grant access to the private asset.
  const privateUrl = playerOrigin + '/af/r/' + '1'.repeat(32) + '.mp4';
  harness.sourceUrl.mockReturnValue(privateUrl);
  await expect(
    armed.prepareAutomatic(
      {
        ...proof,
        snapshot: { userId: 'other-viewer' },
      },
      input,
      signal
    )
  ).resolves.toBeUndefined();
  expect(inspectSource).not.toHaveBeenCalled();

  const url = playerOrigin + '/af/r/' + '1'.repeat(32) + '.mp4';
  harness.sourceUrl.mockReturnValue(url);
  const prepared = await armed.prepareAutomatic(proof, input, signal);
  expect(prepared).toMatchObject({ target, container: 'mpegts' });
  expect(inspectSource).toHaveBeenCalledExactlyOnceWith(
    {
      principalScope: proof.snapshot.userId,
      credentialScope: 'private-sidecar',
      url,
    },
    expect.any(AbortSignal),
    {
      uuid: owner.uuid,
      profileId: owner.profile.id,
      revision: proof.revision,
      session: 'fixture-active-session',
    }
  );
  expect(lease.start).not.toHaveBeenCalled();
  await prepared.release();
});

describe('exact running audio repair', () => {
  it('only plans audio conversion and preserves video', async () => {
    const { prepare, lease } = configureNativeFixture([
      'audio-only',
      'video-only',
      'full',
    ]);
    const result = await prepare(undefined, true, undefined, true);
    expect(result).toBeDefined();
    expect(harness.baselinePlan).not.toHaveBeenCalled();
    expect(harness.directPlan).not.toHaveBeenCalled();
    expect(harness.videoEligibility).not.toHaveBeenCalled();
    expect(harness.audioEligibility).toHaveBeenCalledOnce();
    expect(lease.start).not.toHaveBeenCalled();
  });

  it('declines when observed tracks cannot be preserved', async () => {
    const { prepare, lease } = configureNativeFixture(['audio-only']);
    for (const tracks of [
      [{ type: 'video' }],
      [{ type: 'video' }, { type: 'audio' }, { type: 'audio' }],
      [{ type: 'video' }, { type: 'audio' }, { type: 'subtitle' }],
    ]) {
      lease.observe.mockResolvedValueOnce({ format: 'matroska', tracks });
      expect(await prepare(undefined, true, undefined, true)).toBeUndefined();
    }
    expect(harness.audioEligibility).not.toHaveBeenCalled();
    expect(lease.start).not.toHaveBeenCalled();
  });

  it('declines before resolving when audio-only is disabled', async () => {
    const { prepare } = configureNativeFixture(['full']);
    expect(await prepare(undefined, true, undefined, true)).toBeUndefined();
    expect(harness.resolve).not.toHaveBeenCalled();
  });

  it.each([
    [
      new harness.runtimeError('source-size-limit'),
      'mediated-source-size-limit',
    ],
    [new harness.exactError('input-limit'), 'mediated-probe-input-limit'],
    [new harness.exactError('timeout'), 'mediated-probe-timeout'],
  ])('logs distinct bounded preparation failures', async (error, reason) => {
    const { prepare, lease } = configureNativeFixture(['audio-only']);
    lease.observe.mockRejectedValueOnce(error);
    await expect(prepare()).rejects.toBe(error);
    expect(harness.playbackLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason, result: 'failed' }),
      'Venaryo playback'
    );
  });
});
