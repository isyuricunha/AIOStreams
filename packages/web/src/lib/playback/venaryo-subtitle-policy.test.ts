/* eslint-disable lingui/no-unlocalized-strings -- synthetic test identifiers */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { permitsOptionalSubtitleOmission as permits } from './venaryo-subtitle-policy.js';
const optional = {
  Type: 'Subtitle',
  Codec: 'subrip',
  IsDefault: false,
  IsForced: false,
};
test('only effective subtitles-off preference can omit known optional SubRip tracks', () => {
  assert(permits('None', [optional]));
  assert(permits('None', []));
  assert(permits('None', [{ Type: 'Subtitle', IsExternal: true }]));
  for (const mode of [undefined, 'Default', 'Always', 'Smart', 'OnlyForced'])
    assert(!permits(mode, [optional]));
  for (const change of [
    { IsDefault: true },
    { IsForced: true },
    { IsDefault: undefined },
    { IsForced: undefined },
    { Codec: 'ass' },
    { Codec: undefined },
  ])
    assert(!permits('None', [{ ...optional, ...change }]));
  assert(!permits('None', [optional], 2));
});
