import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  config: {
    jellyfin: { enabled: true },
    bootstrap: {
      baseUrl: 'https://player.example.test',
      venaryoPlayback: {
        enabled: false,
        maxArtifacts: 2,
        origins: [
          {
            principalScope: 'fixture-profile',
            credentialScope: 'public-direct',
          },
        ],
      },
    },
    mediaInfo: { ffprobePath: 'ffprobe' },
  },
  createRuntime: vi.fn(),
  closeRuntime: vi.fn(async () => {}),
  createHls: vi.fn(),
  router: vi.fn(),
  close: vi.fn(async () => {}),
}));
vi.mock('@aiostreams/core', () => ({
  config: harness.config,
  UserRepository: {},
  allSourcesOf: vi.fn(),
}));
vi.mock('./venaryo-runtime.js', () => ({
  createVenaryoRuntime: harness.createRuntime,
}));
vi.mock('./venaryo-hls-router.js', () => ({
  createVenaryoHlsRouter: harness.createHls,
}));
vi.mock('./context.js', () => ({
  venaryoFreshContext: vi.fn(),
  venaryoRequestBearer: vi.fn(),
}));
vi.mock('./items.js', () => ({ decodeForRequest: vi.fn() }));
vi.mock('./resolve.js', () => ({ resolveVenaryoSource: vi.fn() }));
vi.mock('./venaryo-native-policy.js', () => ({
  VENARYO_PUBLIC_CREDENTIAL_SCOPE: 'public-direct',
}));

import {
  advertisesVenaryoPlayback,
  closeVenaryoPlayback,
  initializeVenaryoPlayback,
  venaryoPlaybackRouter,
} from './venaryo-native.js';

function request(
  client = 'AIOStreams Web',
  secure = true,
  principal = 'fixture-profile'
) {
  return {
    jf: { apiKey: null, userId: principal, client: { name: client } },
    secure,
    baseUrl: '/jellyfin',
    get: (name: string) => {
      if (name === 'Host') return 'player.example.test';
      if (name === 'Sec-Fetch-Site') return 'same-origin';
      return undefined;
    },
  } as unknown as Request;
}

afterEach(async () => {
  await closeVenaryoPlayback();
  harness.config.bootstrap.venaryoPlayback.enabled = false;
  harness.config.bootstrap.baseUrl = 'https://player.example.test';
  harness.createRuntime.mockReset();
  harness.createHls.mockReset();
  harness.router.mockReset();
  harness.closeRuntime.mockClear();
  harness.close.mockClear();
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

  it('advertises only a mounted, granted first-party HTTPS viewer and tears it down', async () => {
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
    ).toBe(false);
    const next = vi.fn();
    venaryoPlaybackRouter(request(), {} as Response, next);
    expect(harness.router).toHaveBeenCalledOnce();
    await closeVenaryoPlayback();
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.closeRuntime).toHaveBeenCalledOnce();
    expect(advertisesVenaryoPlayback(request())).toBe(false);
  });
});
