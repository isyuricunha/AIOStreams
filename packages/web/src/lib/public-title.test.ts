/* eslint-disable lingui/no-unlocalized-strings -- fixture values */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicTitleUrl, sharedTitleTarget } from './public-title.js';
test('public share links carry only the canonical public title identity', () => {
  const item = {
    Type: 'Movie',
    ProviderIds: { Imdb: 'tt0133093', Tmdb: '123' },
    Id: 'private',
    UserData: { secret: 'fixture' },
  };
  assert.equal(
    publicTitleUrl('https://public.example.test', item),
    'https://public.example.test/title/movie/tt0133093'
  );
  assert.equal(
    publicTitleUrl('https://public.example.test', { ...item, Type: 'Episode' }),
    undefined
  );
  assert.equal(
    publicTitleUrl('https://public.example.test', {
      ...item,
      ProviderIds: { Imdb: null },
    }),
    undefined
  );
  assert.equal(
    publicTitleUrl('https://public.example.test', {
      ...item,
      ProviderIds: { Imdb: 'tt00000001' },
    }),
    undefined
  );
  for (const base of [
    'https://user:secret@public.example.test',
    'https://public.example.test/jellyfin/u/private',
    'javascript:alert(1)',
    'https://public.example.test/?secret=1',
  ])
    assert.equal(publicTitleUrl(base, item), undefined);
});
test('the login return target is a single packed IMDb title, never a URL or player command', () => {
  for (const id of [
    'a111010000000207e5ffffffff000000',
    'a121020000000e6b33ffffffff000000',
  ])
    assert.equal(sharedTitleTarget('?venaryoTitle=' + id), id);
  for (const target of [
    'https://bad.example',
    '/play/secret',
    'a64101000000020731ffffffff000000',
    'a14101000000020731ffffffff000000',
    'a111010000000207e5ffffffff000000&venaryoTitle=x',
  ])
    assert.equal(sharedTitleTarget('?venaryoTitle=' + target), undefined);
});
