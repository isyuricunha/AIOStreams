/* eslint-disable lingui/no-unlocalized-strings -- test identities */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVersionFailureCache } from './version-failure-cache.js';
test('observations expire without another source starting and remain scoped to an item', () => {
  let now = 1000;
  const cache = createVersionFailureCache(() => now, 100);
  cache.note('a', 'one');
  cache.note('b', 'one');
  cache.note('a', 'two');
  assert(cache.has('a', 'one'));
  assert(!cache.has('a', 'other'));
  assert(!cache.has('c', 'one'));
  now = 1050;
  cache.note('a', 'one');
  now = 1100;
  assert(cache.has('a', 'one'));
  assert(!cache.has('a', 'two'));
  assert(!cache.has('b', 'one'));
  cache.clear('a');
  assert(!cache.has('a', 'one'));
});
test('bounded storage never grows indefinitely', () => {
  const cache = createVersionFailureCache(() => 0);
  for (let i = 0; i < 129; i++) cache.note(String(i), 's');
  assert(!cache.has('0', 's'));
  assert(cache.has('128', 's'));
  for (let i = 0; i < 129; i++) cache.note('128', String(i));
  assert(!cache.has('128', '0'));
  assert(cache.has('128', '128'));
});
