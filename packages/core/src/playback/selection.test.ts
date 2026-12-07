import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  planPlaybackAttempts,
  type PlaybackSelectionCandidate,
} from './selection.js';

describe('planPlaybackAttempts', () => {
  it('keeps native rank across usable and inconclusive sources', () => {
    const ranked = Object.freeze([
      Object.freeze({ id: 'pt-br-4k', availability: 'unknown' }),
      Object.freeze({ id: 'en-1080p', availability: 'usable' }),
      Object.freeze({ id: 'no-probe' }),
      Object.freeze({ id: 'known-compatible', compatibility: 'compatible' }),
    ] satisfies PlaybackSelectionCandidate[]);
    assert.deepEqual(planPlaybackAttempts(ranked, { maxAttempts: 4 }), ranked);
  });

  it('skips known unavailable sources, leaving inconclusive sources in order', () => {
    const failed = { id: 'failed', availability: 'unavailable' } as const;
    const inconclusive = {
      id: 'inconclusive',
      availability: 'unknown',
    } as const;
    const offline = { id: 'offline', availability: 'unavailable' } as const;
    const ready = { id: 'ready', availability: 'usable' } as const;
    const ranked = [failed, inconclusive, offline, ready];
    assert.deepEqual(planPlaybackAttempts(ranked, { maxAttempts: 3 }), [
      inconclusive,
      ready,
    ]);
    assert.deepEqual(
      planPlaybackAttempts([failed, offline], { maxAttempts: 3 }),
      []
    );
  });

  it('can reconsider a source when its availability observation expires', () => {
    const failed = { id: 'a', availability: 'unavailable' } as const;
    const alternate = { id: 'b', availability: 'usable' } as const;
    assert.deepEqual(
      planPlaybackAttempts([failed, alternate], { maxAttempts: 1 }),
      [alternate]
    );
    const expired = { id: 'a', availability: 'unknown' } as const;
    assert.deepEqual(
      planPlaybackAttempts([expired, alternate], { maxAttempts: 1 }),
      [expired]
    );
  });

  it('omits measured incompatibility only from automatic choices', () => {
    const incompatible = {
      id: 'unsupported',
      compatibility: 'incompatible',
      availability: 'usable',
    } as const;
    const playable = { id: 'playable', compatibility: 'compatible' } as const;
    const ranked = [incompatible, playable];
    assert.deepEqual(planPlaybackAttempts(ranked, { maxAttempts: 3 }), [
      playable,
    ]);
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 3,
        requestedSourceId: incompatible.id,
      }),
      [incompatible]
    );
  });

  it('keeps explicit sources even when unavailable, and does not substitute a missing source', () => {
    const manual = { id: 'manual', availability: 'unavailable' } as const;
    const ranked = [{ id: 'automatic' }, manual];
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 3,
        requestedSourceId: 'manual',
      }),
      [manual]
    );
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 3,
        requestedSourceId: 'missing',
      }),
      []
    );
    assert.deepEqual(
      planPlaybackAttempts(ranked, { maxAttempts: 3, requestedSourceId: '' }),
      []
    );
  });

  it('does not substitute or retry an explicitly attempted source', () => {
    assert.deepEqual(
      planPlaybackAttempts([{ id: 'manual' }, { id: 'other' }], {
        maxAttempts: 3,
        requestedSourceId: 'manual',
        attemptedSourceIds: new Set(['manual']),
      }),
      []
    );
  });

  it('uses the first ranked occurrence of a stable id, ignoring rotated URLs', () => {
    const first = {
      id: 'a',
      availability: 'unavailable',
      generation: 1,
    } as const;
    const duplicate = {
      id: 'a',
      availability: 'usable',
      generation: 2,
    } as const;
    const other = { id: 'b', availability: 'usable', generation: 1 } as const;
    const duplicatedOther = { ...other, generation: 2 } as const;
    const missingId = { id: '', generation: 1 } as const;
    assert.deepEqual(
      planPlaybackAttempts(
        [first, duplicate, other, duplicatedOther, missingId],
        {
          maxAttempts: 4,
        }
      ),
      [other]
    );
  });

  it('counts attempted identities against the request budget even if absent after refresh', () => {
    const attempted = new Set(['a', 'removed']);
    const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 3,
        attemptedSourceIds: attempted,
      }),
      [{ id: 'b' }]
    );
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 2,
        attemptedSourceIds: attempted,
        requestedSourceId: 'b',
      }),
      []
    );
    assert.deepEqual(attempted, new Set(['a', 'removed']));
  });

  it('does not carry outcomes or attempted identities across requests', () => {
    const ranked = [{ id: 'a' }, { id: 'b' }];
    assert.deepEqual(
      planPlaybackAttempts(ranked, {
        maxAttempts: 2,
        attemptedSourceIds: new Set(['a']),
      }),
      [{ id: 'b' }]
    );
    assert.deepEqual(planPlaybackAttempts(ranked, { maxAttempts: 2 }), ranked);
  });

  it('plans nothing when the budget is invalid or the candidate list is empty', () => {
    for (const maxAttempts of [
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.deepEqual(
        planPlaybackAttempts([{ id: 'a' }], { maxAttempts }),
        []
      );
    }
    assert.deepEqual(planPlaybackAttempts([], { maxAttempts: 3 }), []);
  });
});
