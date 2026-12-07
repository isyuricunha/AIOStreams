import { describe, expect, it } from 'vitest';
import {
  createPlaybackLogs,
  type PlaybackLog,
} from './venaryo-playback-logs.js';

const scope = {
  owner: 'private-configuration-id',
  profile: '',
  viewer: 'signed-viewer-token',
  itemId: 'private-item-id',
  session: 'private-session-id',
  sourceId: 'private-wire-source-id',
};
const source = {
  sourceId: 'private-provider-source-id',
  addon: 'https://fixture.invalid/private/manifest.json?token=addon-secret',
};
const secret = 'https://fixture.invalid/signed.ts?signature=origin-secret';
const signal = () => new AbortController().signal;

function recorder(options: Parameters<typeof createPlaybackLogs>[1] = {}) {
  const records: PlaybackLog[] = [];
  const log = createPlaybackLogs((record) => records.push(record), options);
  return { records, log };
}

describe('server playback logs', () => {
  it('correlates only signed-in viewer, item, session and source; logs no raw ids', () => {
    const { records, log } = recorder();
    log.plan(scope, source);
    log.plan(scope, source);
    for (const field of Object.keys(scope))
      log.reported({ ...scope, [field]: 'not-the-server-selection' });
    log.redirected(source, false, scope);
    log.redirected(source, false, scope);
    log.reported(scope);
    log.reported(scope);
    expect(records.map((row) => row.result)).toEqual([
      'selected',
      'redirected',
      'client-reported-start',
    ]);
    expect(new Set(records.map((row) => row.attemptId)).size).toBe(1);
    for (const row of records) {
      expect(row).toMatchObject({
        event: 'playback_attempt',
        source: expect.stringMatching(/^[0-9a-f]{16}$/),
        addon: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
    }
    expect(records.map(({ mode, reason }) => [mode, reason])).toEqual([
      ['direct', 'direct-plan'],
      ['direct', 'direct-plan'],
      ['unknown', 'client-report-unverified'],
    ]);
    const json = JSON.stringify(records);
    for (const raw of [
      ...Object.values(scope).filter(Boolean),
      ...Object.values(source),
      'addon-secret',
    ])
      expect(json).not.toContain(raw);
  });

  it('does not attribute a different stream or a placeholder redirect to a selection', () => {
    const { records, log } = recorder();
    log.plan(scope, source);
    log.redirected({ ...source, sourceId: 'another-source' }, false, scope);
    log.redirected(source, true, scope);
    expect(records.map((row) => row.reason)).toEqual([
      'direct-plan',
      'direct-request',
      'placeholder',
    ]);
    expect(new Set(records.map((row) => row.attemptId)).size).toBe(3);
  });

  it('does not label the first frame of a fallback as direct even with the same memo ID', async () => {
    const { records, log } = recorder();
    log.plan(scope, source);
    log.redirected(source, false, scope);
    const job = log.worker(
      'remux',
      'device-compatible-remux',
      source,
      signal(),
      () => ({
        ready: Promise.resolve(),
        done: Promise.resolve(),
      })
    );
    await job.ready;
    // The Web fallback intentionally keeps the same ItemId, MediaSourceId and
    // PlaySessionId as the native offer, and can even report DirectPlay.
    log.reported(scope);
    expect(records.map(({ mode, result }) => [mode, result])).toEqual([
      ['direct', 'selected'],
      ['direct', 'redirected'],
      ['remux', 'attempted'],
      ['remux', 'playlist-ready'],
      ['remux', 'packaged'],
      ['unknown', 'client-reported-start'],
    ]);
    const report = records.at(-1)!;
    expect(report.reason).toBe('client-report-unverified');
    expect(report.attemptId).toBe(records[0].attemptId);
    expect(report.attemptId).not.toBe(records[2].attemptId);
  });

  it('starts a distinct attempt after an exact stop, even when PlaybackInfo reuses the memo ID', () => {
    const { records, log } = recorder();
    log.plan(scope, source);
    log.redirected(source, false, scope, true);
    log.reported(scope);
    log.stopped({ ...scope, viewer: 'another-signed-viewer' });
    log.plan(scope, source);
    log.reported(scope);
    expect(records).toHaveLength(3);
    log.stopped(scope);
    for (let i = 0; i < 3; i++) log.redirected(source, false, scope, true);
    expect(records).toHaveLength(3);
    log.plan(scope, source);
    for (let i = 0; i < 3; i++) log.redirected(source, false, scope, true);
    log.reported(scope);
    expect(records.map(({ result }) => result)).toEqual([
      'selected',
      'redirected',
      'client-reported-start',
      'selected',
      'redirected',
      'client-reported-start',
    ]);
    const attempts = records.map(({ attemptId }) => attemptId);
    expect(attempts.slice(0, 3)).toEqual(Array(3).fill(attempts[0]));
    expect(attempts.slice(3)).toEqual(Array(3).fill(attempts[3]));
    expect(attempts[0]).not.toBe(attempts[3]);
  });

  it('logs an unverified cached replay under a new ID without fabricating a selection', () => {
    const { records, log } = recorder();
    log.plan(scope, source);
    log.reported(scope);
    log.stopped(scope);
    log.reported(scope);
    log.reported(scope);
    expect(records.map(({ mode, result }) => [mode, result])).toEqual([
      ['direct', 'selected'],
      ['unknown', 'client-reported-start'],
      ['unknown', 'client-reported-start'],
    ]);
    const replay = records[2].attemptId;
    expect(replay).not.toBe(records[1].attemptId);
    log.redirected(source, false, scope, true);
    log.redirected(source, false, scope, true);
    expect(records[3]).toMatchObject({
      attemptId: replay,
      mode: 'direct',
      result: 'redirected',
    });
    expect(records).toHaveLength(4);
  });

  it('coalesces authenticated ranges without PlaybackInfo and ignores unbound ranges', () => {
    const { records, log } = recorder();
    log.redirected(source, false, undefined, true);
    expect(records).toHaveLength(0);
    log.redirected(source, false, scope, true);
    log.redirected(source, false, scope, true);
    log.reported(scope);
    expect(records.map(({ mode, result }) => [mode, result])).toEqual([
      ['direct', 'redirected'],
      ['unknown', 'client-reported-start'],
    ]);
    expect(records[1].attemptId).toBe(records[0].attemptId);
  });

  it('expires old selections, bounds memory and ignores oversized inputs', () => {
    let time = 0;
    const { records, log } = recorder({
      now: () => time,
      maxPlans: 1,
      ttlMs: 5_000,
    });
    const second = { ...scope, itemId: 'another-item' };
    log.plan(scope, source);
    log.plan(second, source);
    log.reported(scope);
    time = 5_001;
    log.reported(second);
    log.plan({ ...scope, session: 'x'.repeat(1025) }, source);
    expect(records.map((row) => row.result)).toEqual(['selected', 'selected']);
    log.plan(scope, source);
    log.reported(scope);
    expect(records.at(-1)?.result).toBe('client-reported-start');
    expect(records.at(-1)?.attemptId).toBe(records.at(-2)?.attemptId);
  });

  it('returns the exact HLS job and logs stages under one transcode attempt', async () => {
    const { records, log } = recorder();
    const ready = Promise.withResolvers<object>();
    const done = Promise.withResolvers<void>();
    const job = { ready: ready.promise, done: done.promise };
    expect(
      log.worker('transcode', 'software-audio', source, signal(), () => job)
    ).toBe(job);
    ready.resolve({ internalUrl: secret });
    await job.ready;
    done.resolve();
    await job.done;
    expect(records.map((row) => [row.mode, row.reason, row.result])).toEqual([
      ['transcode', 'software-audio', 'attempted'],
      ['transcode', 'software-audio', 'playlist-ready'],
      ['transcode', 'software-audio', 'packaged'],
    ]);
    expect(new Set(records.map((row) => row.attemptId)).size).toBe(1);
    expect(JSON.stringify(records)).not.toContain('origin-secret');
  });

  it.each([
    { code: 'backend-failed', cancelled: false, exposed: true, aborted: true },
    { code: secret, cancelled: false, exposed: false, aborted: false },
    { code: 'cancelled', cancelled: true, exposed: true, aborted: true },
  ])(
    'logs one safe worker termination (exposed: $exposed, cancelled: $cancelled)',
    async ({ code, cancelled, exposed, aborted }) => {
      const { records, log } = recorder();
      const controller = new AbortController();
      const ready = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      log.worker('remux', 'automatic-remux', source, controller.signal, () => ({
        ready: ready.promise,
        done: done.promise,
      }));
      const err = Object.assign(new Error(secret), {
        name: 'HlsWorkerError',
        code,
        stderr: 'secret-worker-stderr',
      });
      if (aborted) controller.abort(err);
      ready.reject(err);
      done.reject(err);
      await Promise.allSettled([ready.promise, done.promise]);
      expect(records.map((row) => row.result)).toEqual([
        'attempted',
        cancelled ? 'cancelled' : 'failed',
      ]);
      expect(records[1].workerCode).toBe(exposed ? code : undefined);
      expect(records[1].attemptId).toBe(records[0].attemptId);
      expect(JSON.stringify(records)).not.toMatch(
        /origin-secret|secret-worker-stderr/
      );
    }
  );

  it('does not swallow the original error or let diagnostics break playback', () => {
    const { records, log } = recorder();
    const err = new Error(secret);
    expect(() =>
      log.worker('remux', 'automatic-remux', source, signal(), () => {
        throw err;
      })
    ).toThrow(err);
    expect(records[1]).toMatchObject({ result: 'failed' });
    expect(JSON.stringify(records)).not.toContain('origin-secret');
    const broken = createPlaybackLogs(() => {
      throw err;
    });
    expect(() => broken.redirected(source, false)).not.toThrow();
  });
});
