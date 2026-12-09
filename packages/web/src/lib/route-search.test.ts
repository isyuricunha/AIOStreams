/* eslint-disable lingui/no-unlocalized-strings -- synthetic route fixtures */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultParseSearch,
  defaultStringifySearch,
} from '@tanstack/react-router';
import { parseRouteSearch } from './route-search.js';

test('preserves opaque decimal-only IDs in plain and serialized playback links', () => {
  const id = '21212121212121212121212121212121';
  for (const key of ['source', 'pick', 'playlist']) {
    assert.equal(parseRouteSearch('?' + key + '=' + id)[key], id);
    assert.equal(
      parseRouteSearch('?' + key + '=00000000000000000000000000000001')[key],
      '00000000000000000000000000000001'
    );
    assert.equal(
      parseRouteSearch(defaultStringifySearch({ [key]: id }))[key],
      id
    );
  }
});
test('preserves default parsing for ordinary, quoted and repeated search parameters', () => {
  for (const query of [
    '?start=1234&source=ab01&playlist=example',
    '?source=123&source=456',
    '?source=%2221212121212121212121212121212121%22',
    '?q=1234&trailer=0&genre=Drama',
    '?source=42&start=0',
    '?source=',
  ]) {
    assert.deepEqual(parseRouteSearch(query), defaultParseSearch(query));
  }
});
