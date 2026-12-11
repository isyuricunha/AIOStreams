import assert from 'node:assert/strict';
import { it } from 'node:test';
import type {
  Catalog,
  MetaPreview,
  UserData,
  WatchStateRow,
} from '@aiostreams/core';
import {
  catalogWindow,
  pageTitles,
  roundRobinTitles,
  uniqueTitles,
  warmCatalogs,
  watchTitles,
} from '../../src/routes/jellyfin/cache-warm-plan.js';

const expect = (actual: unknown) => ({
  toEqual: (expected: unknown) => assert.deepEqual(actual, expected),
  toBe: (expected: unknown) => assert.equal(actual, expected),
});

const catalog = (
  id: string,
  extra?: Catalog['extra'],
  type = 'movie'
): Catalog => ({ id, type, name: id, extra });
const title = (id: string, released?: string): MetaPreview => ({
  id,
  type: 'movie',
  name: id,
  released,
});

it('expands merged shelves once without including search-only or live catalogs', () => {
  const a = catalog('one.top');
  const b = catalog('two.latest');
  const search = catalog('one.search', [{ name: 'search', isRequired: true }]);
  const live = catalog('one.live', undefined, 'tv');
  const merged = catalog('aiostreams.merged.home');
  const config = {
    mergedCatalogs: [
      {
        id: merged.id,
        enabled: true,
        catalogIds: ['type=movie&id=two.latest', 'type=movie&id=one.search'],
      },
    ],
  } as Pick<UserData, 'mergedCatalogs'>;
  const all = [a, b, search, live];
  expect(
    warmCatalogs([merged, a, b, search, live], config, (type, id) =>
      all.find((c) => c.type === type && c.id === id)
    )
  ).toEqual([b, a]);
});

it('rotates fairly even when the first shelves are prioritized or the budget is one', () => {
  const all = Array.from({ length: 7 }, (_, i) => catalog('a.' + i));
  const a = catalogWindow(all, 0, 4);
  const b = catalogWindow(all, 2, 4);
  const c = catalogWindow(all, 4, 4);
  expect(a.priority).toEqual(all.slice(0, 2));
  expect(new Set([...a.rotating, ...b.rotating, ...c.rotating]).size).toBe(5);
  expect(catalogWindow(all, 4, 1).rotating).toEqual([all[4]]);
  expect(catalogWindow([], 123, 4).rotating).toEqual([]);
});

it('prioritizes known recent release dates without changing catalog order or guessing future releases', () => {
  const items = [
    title('first'),
    title('future', '2030-01-01'),
    title('recent', '2026-12-09'),
    title('old', '2020-01-01'),
    title('recent', '2026-12-09'),
  ];
  expect(
    pageTitles(items, 2, Date.parse('2026-12-11')).map((t) => t.id)
  ).toEqual(['recent', 'first']);
  expect(items[0].id).toBe('first');
  expect(
    uniqueTitles([
      { type: 'tv', id: 'x' },
      { type: 'movie', id: 'aiostreamserror.x' },
    ])
  ).toEqual([]);
  expect(
    roundRobinTitles([
      [title('a'), title('b')],
      [title('c'), title('a'), title('d')],
    ]).map((t) => t.id)
  ).toEqual(['a', 'c', 'b', 'd']);
  const rows = [
    { mediaType: 'series', baseId: 'series-a' },
    { mediaType: 'movie', baseId: 'movie-b', dropped: true },
  ] as WatchStateRow[];
  expect(watchTitles(rows)).toEqual([{ type: 'series', id: 'series-a' }]);
});
