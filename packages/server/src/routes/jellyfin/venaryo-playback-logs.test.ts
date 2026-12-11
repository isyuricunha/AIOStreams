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

const MINUTE = 60_000;
const MEMO_TTL = 4 * 60 * MINUTE;
function recorder(
  options: Partial<Parameters<typeof createPlaybackLogs>[1]> = {}
) {
  const records: PlaybackLog[] = [];
  const log = createPlaybackLogs((record) => records.push(record), {
    memoTtlMs: MEMO_TTL,
    ...options,
  });
  return { records, log };
}

describe('server playback logs', () => {
  it('allowlists server preparation evidence and rejects arbitrary diagnostics', () => {
    const { records, log } = recorder();
    log.attempt('unknown', 'mediated-http-not-authorized', source, {
      stage: 'open',
      policyDetail: 'redirect-limit',
    })('failed');
    log.attempt('unknown', 'mediated-prepare-error', source, {
      stage: 'probe',
      policyDetail: secret,
      probeCode: secret,
      planDetail: secret,
      httpStatus: 999,
      url: secret,
    } as unknown as Parameters<typeof log.attempt>[3])('failed');
    expect(records[0]).toMatchObject({
      stage: 'open',
      policyDetail: 'redirect-limit',
    });
    expect(records[1]).toMatchObject({ stage: 'probe' });
    expect(records[1]).not.toHaveProperty('policyDetail');
    expect(records[1]).not.toHaveProperty('httpStatus');
    expect(JSON.stringify(records)).not.toContain(secret);
  });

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

  it('logs a distinct cached replay after a stop beyond the short offer deadline', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.plan(scope, source);
    log.reported(scope);
    time = 5 * MINUTE + 1_000;
    log.stopped(scope);
    time = 15 * MINUTE;
    log.redirected(source, false, scope, true);
    expect(records).toHaveLength(2);
    time = 20 * MINUTE;
    log.reported(scope);
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({
      mode: 'unknown',
      result: 'client-reported-start',
    });
    expect(records[2].attemptId).not.toBe(records[1].attemptId);
  });

  it('keeps one ID across fifteen minutes of Range requests without a client start', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    for (let minute = 0; minute <= 15; minute++) {
      time = minute * MINUTE;
      log.redirected(source, false, scope, true);
    }
    expect(records).toHaveLength(1);
    expect(records[0].result).toBe('redirected');
    log.reported(scope);
    expect(records[1].attemptId).toBe(records[0].attemptId);
  });

  it.each([false, true])(
    'mirrors the sliding memo deadline on authenticated delivery (stopped: %s)',
    (stopped) => {
      let time = 0;
      const { records, log } = recorder({ now: () => time });
      log.redirected(source, false, scope, true);
      if (stopped) log.stopped(scope);
      time = MEMO_TTL - MINUTE;
      log.redirected(source, false, scope, true);
      time = MEMO_TTL + MINUTE;
      log.redirected(source, false, scope, true);
      expect(records).toHaveLength(1);
      time += MEMO_TTL;
      log.reported(scope);
      expect(records).toHaveLength(1);
      log.redirected(source, false, scope, true);
      expect(records).toHaveLength(2);
      expect(records[1].attemptId).not.toBe(records[0].attemptId);
    }
  );

  it('renews an external playback through Progress alone across more than four hours', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.plan(scope, source);
    log.reported(scope);
    time = 180 * MINUTE;
    log.progress(scope);
    time = 360 * MINUTE;
    log.progress(scope);
    expect(records).toHaveLength(2);
    time = 420 * MINUTE;
    log.stopped(scope);
    time = 480 * MINUTE;
    log.reported(scope);
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({
      mode: 'unknown',
      result: 'client-reported-start',
    });
    expect(records[2].attemptId).not.toBe(records[1].attemptId);
  });

  it('does not renew another owner, profile, viewer, item, session, or source using Progress', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.plan(scope, source);
    log.reported(scope);
    time = MEMO_TTL - MINUTE;
    for (const field of Object.keys(scope))
      log.progress({ ...scope, [field]: 'unrelated' });
    time += 2 * MINUTE;
    log.stopped(scope);
    log.reported(scope);
    expect(records).toHaveLength(2);
  });

  it('does not promote unconfirmed offers or create a binding from Progress', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.progress(scope);
    log.reported(scope);
    expect(records).toHaveLength(0);
    log.plan(scope, source);
    time = 4 * MINUTE;
    log.progress(scope);
    time = 6 * MINUTE;
    log.reported(scope);
    expect(records.map(({ result }) => result)).toEqual(['selected']);
  });

  it('does not renew a stopped or already expired attempt from Progress', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.plan(scope, source);
    log.reported(scope);
    time = 10 * MINUTE;
    log.stopped(scope);
    time = MEMO_TTL;
    log.progress(scope);
    expect(records).toHaveLength(2);
    time += 11 * MINUTE;
    log.progress(scope);
    log.reported(scope);
    expect(records).toHaveLength(2);
  });

  it('expires an unconfirmed offer rather than attributing a late client report to it', () => {
    let time = 0;
    const { records, log } = recorder({ now: () => time });
    log.plan(scope, source);
    time = 4 * MINUTE;
    log.plan(scope, source);
    time = 5 * MINUTE + 1_000;
    log.reported(scope);
    expect(records).toHaveLength(1);
    log.plan(scope, source);
    expect(records).toHaveLength(2);
    expect(records[1].attemptId).not.toBe(records[0].attemptId);
  });

  it('evicts an unconfirmed offer before active or stopped data within the shared cap', () => {
    const { records, log } = recorder({ maxPlans: 3 });
    const active = { ...scope, itemId: 'active' };
    const ended = { ...scope, itemId: 'stopped' };
    const offer = { ...scope, itemId: 'short-lived' };
    const incoming = { ...scope, itemId: 'next' };
    log.redirected(source, false, active, true);
    log.redirected(source, false, ended, true);
    log.stopped(ended);
    log.plan(offer, source);
    log.plan(incoming, source);
    expect(records).toHaveLength(4);
    log.reported(offer);
    expect(records).toHaveLength(4);
    log.reported(active);
    log.reported(ended);
    log.reported(incoming);
    expect(records).toHaveLength(7);
    expect(records[4].attemptId).toBe(records[0].attemptId);
    expect(records[5].attemptId).not.toBe(records[1].attemptId);
    expect(records[6].attemptId).toBe(records[3].attemptId);
  });

  it('bounds the active and stopped states even when no short-lived offer can be evicted', () => {
    const { records, log } = recorder({ maxPlans: 2 });
    const recent = { ...scope, itemId: 'active' };
    const ended = { ...scope, itemId: 'stopped' };
    const incoming = { ...scope, itemId: 'next' };
    log.redirected(source, false, recent, true);
    log.redirected(source, false, ended, true);
    log.stopped(ended);
    log.redirected(source, false, recent, true);
    log.redirected(source, false, incoming, true);
    log.reported(ended);
    expect(records).toHaveLength(3);
    log.reported(recent);
    log.reported(incoming);
    expect(records).toHaveLength(5);
    expect(records[3].attemptId).toBe(records[0].attemptId);
    expect(records[4].attemptId).toBe(records[2].attemptId);
  });

  it('expires old selections, bounds memory and ignores oversized inputs', () => {
    let time = 0;
    const { records, log } = recorder({
      now: () => time,
      maxPlans: 1,
      offerTtlMs: 5_000,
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
    const broken = createPlaybackLogs(
      () => {
        throw err;
      },
      { memoTtlMs: MEMO_TTL }
    );
    expect(() => broken.redirected(source, false)).not.toThrow();
  });
});

describe('independent first-party browser receipts', () => {
  it('binds the exact viewer and each overlapping open even when legacy events are reordered', () => {
    let now = 0;
    const { log, records } = recorder({ now: () => now });
    const offer = log.plan(scope, source)!;
    now += 10 * MINUTE + 1;
    expect(log.begin({ ...scope, profile: 'other' }, offer)).toBeUndefined();
    expect(log.begin({ ...scope, viewer: 'other' }, offer)).toBeUndefined();
    expect(log.begin({ ...scope, session: 'other' }, offer)).toBeUndefined();
    const second = log.begin(scope, offer)!;
    const delayedFirst = log.begin(scope, offer)!;
    expect(second).not.toBe(delayedFirst);
    log.reported(scope);
    log.stopped(scope);
    log.observed(scope, delayedFirst, 'closed', undefined, undefined);
    log.observed(scope, second, 'delayed', undefined, undefined);
    log.observed(scope, second, 'delayed', undefined, undefined);
    log.observed(scope, second, 'failed', 'native-source-unusable', 503);
    log.observed(scope, second, 'started', undefined, undefined);
    expect(
      records.filter((r) => r.attemptId === second).map((r) => r.result)
    ).toEqual([
      'client-opened',
      'client-startup-delayed',
      'client-reported-failure',
    ]);
    expect(records.at(-1)).toMatchObject({
      reason: 'native-source-unusable',
      selectionId: offer,
    });
    expect(records.at(-1)).not.toHaveProperty('httpStatus');
    expect(JSON.stringify(records)).not.toContain(scope.viewer);
    expect(JSON.stringify(records)).not.toContain(scope.sourceId);
    const late = log.begin(scope, offer)!;
    log.observed(scope, late, 'delayed', undefined, undefined);
    log.observed(scope, late, 'started', undefined, undefined);
    expect(records.at(-1)).toMatchObject({
      attemptId: late,
      result: 'client-reported-start',
    });
    now += 15 * MINUTE;
    expect(log.begin(scope, offer)).toBeUndefined();
  });

  it('allows only scoped prepared fallback and an actual numeric HLS status', () => {
    const { log, records } = recorder();
    const grant = log.preparedOffer(scope)!;
    expect(log.begin(scope, grant.OfferId)).toBeUndefined();
    const prepared = { ...scope, session: grant.SessionId };
    const receipt = log.begin(prepared, grant.OfferId)!;
    log.observed(prepared, receipt, 'failed', 'hls-lease-renewal-failed', 503);
    log.observed(
      prepared,
      receipt,
      'fallback',
      'hls-lease-renewal-failed',
      503
    );
    expect(records.at(-1)).toMatchObject({
      attemptId: receipt,
      reason: 'hls-lease-renewal-failed',
      result: 'client-renderer-fallback',
    });
    expect(records.at(-1)).not.toHaveProperty('httpStatus');
    const second = log.begin(prepared, grant.OfferId)!;
    log.observed(prepared, second, 'fallback', 'hls-network', 503);
    expect(records.at(-1)).toMatchObject({
      reason: 'hls-network',
      httpStatus: 503,
    });
    expect(JSON.stringify(records)).not.toContain(grant.SessionId);
  });

  it('records named remux renewal loss terminally only on an unclosed startup receipt', () => {
    const { log, records } = recorder();
    const offer = log.plan(scope, source)!;
    const canceled = log.begin(scope, offer)!;
    const exhausted = log.begin(scope, offer)!;
    log.observed(scope, canceled, 'closed', undefined, undefined);
    log.observed(scope, canceled, 'failed', 'hls-lease-renewal-failed', 503);
    log.observed(scope, exhausted, 'fallback', 'hls-lease-renewal-failed', 503);
    log.observed(scope, exhausted, 'failed', 'hls-lease-renewal-failed', 503);
    log.observed(scope, exhausted, 'failed', 'hls-lease-renewal-failed', 503);
    const failures = records.filter(
      (r) => r.reason === 'hls-lease-renewal-failed'
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      attemptId: exhausted,
      result: 'client-reported-failure',
    });
    expect(failures[0]).not.toHaveProperty('httpStatus');
  });

  it('bounds accepted claims and never assigns an unknown receipt to another attempt', () => {
    const { log, records } = recorder({ maxPlans: 1 });
    const grant = log.plan(scope, source)!;
    const first = log.begin(scope, grant)!;
    for (let i = 0; i < 7; i++) expect(log.begin(scope, grant)).toBeDefined();
    expect(log.begin(scope, grant)).toBeUndefined();
    const length = records.length;
    log.observed(scope, first, 'failed', 'native-network', 503);
    expect(records).toHaveLength(length);
  });
});
