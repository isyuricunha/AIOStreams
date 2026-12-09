/* eslint-disable lingui/no-unlocalized-strings -- synthetic tracks */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureRecovery, recoveredTrack } from './recovery-preferences.js';
import type { EngineTrack, ServerSubtitle } from './engine.js';

const audio: EngineTrack = {
  id: '1',
  type: 'audio',
  label: 'Portuguese',
  lang: 'por',
  codec: 'aac',
};
const subtitle: EngineTrack = {
  id: 'mkv:2',
  type: 'subtitle',
  label: 'Portuguese',
  lang: 'por',
  forced: true,
};
const server: ServerSubtitle = {
  id: 'server:3',
  label: 'Brazilian',
  lang: 'por',
  url: 'https://fixture.test/sub.vtt',
  stream: {
    Index: 3,
    Type: 'Subtitle',
    Codec: 'vtt',
    Language: 'por',
    IsExternal: true,
  },
};

test('same-source recovery restores only unique matching track facts and speed', () => {
  const saved = captureRecovery(
    1.25,
    audio.id,
    subtitle.id,
    [audio, subtitle],
    [server]
  );
  assert.equal(saved.rate, 1.25);
  assert.equal(recoveredTrack(saved.audio, 'audio', [audio], []), audio.id);
  assert.equal(
    recoveredTrack(saved.subtitle!, 'subtitle', [subtitle], []),
    subtitle.id
  );
  assert.equal(
    recoveredTrack(saved.audio, 'audio', [{ ...audio, lang: 'eng' }], []),
    undefined
  );
  assert.equal(
    recoveredTrack(saved.audio, 'audio', [audio, audio], []),
    undefined
  );
  assert.equal(
    recoveredTrack(
      saved.subtitle!,
      'subtitle',
      [{ ...subtitle, forced: false }],
      []
    ),
    undefined
  );
});

test('server subtitle identity survives delayed listing, but not unrelated tracks or duplicate IDs', () => {
  const saved = captureRecovery(1.5, null, server.id, [], [server]);
  assert.equal(recoveredTrack(saved.subtitle!, 'subtitle', [], []), undefined);
  assert.equal(
    recoveredTrack(
      saved.subtitle!,
      'subtitle',
      [],
      [{ ...server, url: 'https://fixture.test/fresh.vtt' }]
    ),
    server.id
  );
  assert.equal(
    recoveredTrack(
      saved.subtitle!,
      'subtitle',
      [],
      [{ ...server, stream: { ...server.stream, Language: 'eng' } }]
    ),
    undefined
  );
  assert.equal(
    recoveredTrack(saved.subtitle!, 'subtitle', [], [server, server]),
    undefined
  );
});

test('explicit subtitle off, missing local files and invalid rate remain distinct', () => {
  assert.equal(captureRecovery(1, null, null, [], []).subtitle, null);
  assert.equal(captureRecovery(1, null, undefined, [], []).subtitle, undefined);
  const local: EngineTrack = {
    id: 'file:0',
    type: 'subtitle',
    label: 'Local',
    external: true,
  };
  const saved = captureRecovery(NaN, null, local.id, [local], []);
  assert.equal(saved.subtitle, undefined);
  assert.equal(saved.rate, 1);
});
