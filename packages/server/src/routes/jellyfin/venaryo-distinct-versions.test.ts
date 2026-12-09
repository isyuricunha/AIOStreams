import type { MediaSourceRecord } from '@aiostreams/core';
import { describe, expect, it } from 'vitest';
import { distinctHttpVersions } from './venaryo-distinct-versions.js';

const base: MediaSourceRecord = {
  msid: 'first',
  url: 'https://media.example.test/movie.mp4?sig=one',
  label: 'Fixture 1080p',
  container: 'mp4',
  subtitles: [],
  live: false,
  extension: {
    name: 'Fixture',
    description: 'Dubbed',
    addon: 'Fixture',
    type: 'http',
    visualTags: [],
    audioTags: [],
    audioChannels: [],
    languages: [],
  },
};
const version = (
  msid: string,
  change: Partial<MediaSourceRecord> = {}
): MediaSourceRecord => ({ ...base, msid, ...change });
describe('exact direct HTTP version listing', () => {
  it('retains the first ranked record without mutating source IDs or memo', () => {
    const first = version('one', {
      extension: { ...base.extension, index: 0, id: 'one' },
    });
    const duplicate = version('two', {
      extension: { ...base.extension, index: 4, id: 'two' },
    });
    const other = version('three', {
      url: 'https://mirror.example.test/movie.mp4?sig=one',
    });
    const input = [first, duplicate, other];
    expect(distinctHttpVersions(input)).toEqual([first, other]);
    expect(input.map((s) => s.msid)).toEqual(['one', 'two', 'three']);
  });
  it('preserves distinct signed URLs, headers, language, subtitles and response policies', () => {
    const versions = [
      base,
      version('signature', {
        url: 'https://media.example.test/movie.mp4?sig=two',
      }),
      version('headers', {
        requestHeaders: { Referer: 'https://ref.example.test/' },
      }),
      version('audio', {
        extension: { ...base.extension, languages: ['Portuguese (Brazil)'] },
      }),
      version('subtitles', {
        subtitles: [
          {
            id: 's',
            url: 'https://media.example.test/s.vtt',
            lang: 'por',
            source: 'stream',
            forced: true,
          },
        ],
      }),
      version('size', { size: 100 }),
      version('response', { requiresResponseHeaders: true }),
      version('different label', { label: 'Different' }),
    ];
    expect(distinctHttpVersions(versions)).toEqual(versions);
  });
  it('does not collapse live, proxied, mediated, notices or unsupported transports', () => {
    for (const change of [
      { live: true },
      { notice: true },
      { needs: 'headers' as const },
      { requiresResponseHeaders: true },
      { extension: { ...base.extension, proxied: true } },
      { extension: { ...base.extension, type: 'debrid' } },
      { url: 'magnet:?xt=fixture' },
    ]) {
      const a = version('one', change),
        b = version('two', change);
      expect(distinctHttpVersions([a, b])).toEqual([a, b]);
    }
  });
  it('uses exact structural equality rather than object insertion order', () => {
    const first = version('one', { requestHeaders: { A: '1', B: '2' } }),
      second = version('two', { requestHeaders: { B: '2', A: '1' } });
    expect(distinctHttpVersions([first, second])).toEqual([first]);
  });
});
