/* eslint-disable lingui/no-unlocalized-strings -- synthetic test descriptors */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceInfo } from '../jellyfin/types.js';
import {
  persistentStallCandidate,
  scopedVersionLookup,
} from './persistent-stall.js';

const source = (id: string, extra: Partial<SourceInfo> = {}): SourceInfo => ({
  Id: id,
  Type: 'Default',
  Path: 'https://media.example.test/' + id + '.mp4',
  IsRemote: true,
  SupportsDirectPlay: true,
  SupportsTranscoding: false,
  RunTimeTicks: 400_000_000,
  MediaStreams: [],
  ...extra,
});
const prior = source('one');
const next = source('two');
test('persistent stall chooses only an ordered, compatible direct alternate', () => {
  assert.equal(
    persistentStallCandidate([prior, next], prior, 8000, 40000),
    next
  );
  assert.equal(
    persistentStallCandidate([next, prior], prior, 8000, 40000),
    undefined
  );
  assert.equal(persistentStallCandidate([next], prior, 8000, 40000), undefined);
  assert.equal(
    persistentStallCandidate([prior, prior, next], prior, 8000, 40000),
    undefined
  );
  assert.equal(
    persistentStallCandidate([prior, next, next], prior, 8000, 40000),
    undefined
  );
  assert.equal(
    persistentStallCandidate([prior, next], prior, 39500, 40000),
    undefined
  );
  assert.equal(
    persistentStallCandidate([prior, next], prior, 8000, Infinity),
    undefined
  );
});
test('preserves different durations, track semantics and restricted delivery instead of guessing', () => {
  for (const candidate of [
    source('two', { RunTimeTicks: undefined }),
    source('two', { RunTimeTicks: 500_000_000 }),
    source('two', { Path: prior.Path }),
    source('two', { Path: 'file:///private' }),
    source('two', { SupportsDirectPlay: false }),
    source('two', { SupportsTranscoding: true }),
    source('two', { VenaryoRequiresMediation: true }),
    source('two', { IsInfiniteStream: true }),
    source('two', { RequiredHttpHeaders: { Authorization: 'fixture' } }),
    source('two', {
      MediaStreams: [{ Type: 'Subtitle', IsForced: true, Language: 'por' }],
    }),
  ]) {
    assert.equal(
      persistentStallCandidate([prior, candidate], prior, 8000, 40000),
      undefined
    );
  }
});
test('late shared lookup cannot replace a changed or cancelled playback action', async () => {
  for (const mode of ['cancel', 'owner', 'resume', 'valid'] as const) {
    let owns = true;
    let accepted = 0;
    const controller = new AbortController();
    let finish!: (value: string) => void;
    const held = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const pending = scopedVersionLookup(
      () => owns,
      () => held,
      () => {
        accepted++;
        return true;
      },
      controller.signal
    );
    if (mode === 'cancel') controller.abort();
    if (mode === 'owner' || mode === 'resume') owns = false;
    finish('two');
    assert.equal(await pending, mode === 'valid');
    assert.equal(accepted, mode === 'valid' ? 1 : 0);
  }
});
