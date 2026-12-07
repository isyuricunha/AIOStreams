import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compareVersions,
  DOCS_BASE_URL,
  DOCS_CHANGELOG_URL,
  fetchReleasePage,
  PROJECT_URL,
  publishedRelease,
  RELEASES_API,
  releaseChannel,
  releaseMatchesChannel,
  versionJump,
} from '../venaryo-release';

const gh = (tag: string, fields: Record<string, unknown> = {}) => ({
  id: 42,
  tag_name: tag,
  published_at: '2026-01-01T12:00:00Z',
  draft: false,
  prerelease: tag.includes('-rc.'),
  body: null,
  ...fields,
});

afterEach(() => vi.unstubAllGlobals());

describe('Venaryo release identity', () => {
  it('uses canonical browser links and an immutable repository ID for API reads', () => {
    expect(PROJECT_URL).toBe('https://github.com/isyuricunha/Venaryo');
    expect(DOCS_BASE_URL).toBe(
      'https://github.com/isyuricunha/Venaryo/blob/Venaryo/packages/docs/content/docs'
    );
    expect(DOCS_CHANGELOG_URL).toBe(
      'https://github.com/isyuricunha/Venaryo/blob/Venaryo/CHANGELOG.md'
    );
    expect(RELEASES_API).toBe(
      'https://api.github.com/repositories/1486835197/releases'
    );
  });

  it.each([
    'v2.38.1',
    '2.38.1',
    'desktop',
    'venaryo-v1.01.0',
    'venaryo-v1.2.3-rc.01',
    'venaryo-v1.2.3-rc.0',
    'venaryo-v1.2.3-rc.1000000',
    'venaryo-v1.2.0\n',
    'unreleased',
  ])('rejects inherited and malformed tag %j', (tag) => {
    expect(releaseChannel(tag)).toBe('dev');
    expect(publishedRelease(gh(tag))).toBeUndefined();
  });

  it('shows only final releases on stable; allows graduating from RC to final', () => {
    expect(releaseChannel('venaryo-v1.2.3-rc.3')).toBe('rc');
    expect(releaseMatchesChannel('venaryo-v1.2.3-rc.3', 'stable')).toBe(false);
    expect(releaseMatchesChannel('venaryo-v1.2.3', 'rc')).toBe(true);
    expect(releaseMatchesChannel('venaryo-v1.2.3', 'dev')).toBe(false);
    expect(compareVersions('venaryo-v1.2.3', 'venaryo-v1.2.3-rc.99')).toBe(1);
    expect(compareVersions('venaryo-v1.2.3-rc.10', 'venaryo-v1.2.3-rc.2')).toBe(
      1
    );
    expect(compareVersions('venaryo-v10.0.0', 'venaryo-v9.99.99')).toBe(1);
    expect(versionJump('v2.38.1', 'venaryo-v1.0.0')).toBe(null);
    expect(versionJump('venaryo-v0.1.0', 'venaryo-v0.2.0')).toBe('minor');
  });

  it('rejects drafts, missing publication, and a mismatched GitHub prerelease flag', () => {
    expect(
      publishedRelease(gh('venaryo-v1.2.3', { draft: true }))
    ).toBeUndefined();
    expect(
      publishedRelease(gh('venaryo-v1.2.3', { published_at: null }))
    ).toBeUndefined();
    expect(
      publishedRelease(gh('venaryo-v1.2.3-rc.1', { prerelease: false }))
    ).toBeUndefined();
    expect(
      publishedRelease(gh('venaryo-v1.2.3', { prerelease: true }))
    ).toBeUndefined();
  });

  it('queries the correct fork without credentials and only links to its published tags', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      Response.json(
        [
          gh('v2.38.1'),
          gh('venaryo-v1.2.3', { html_url: 'https://example.org/other' }),
          gh('venaryo-v1.2.4', { draft: true }),
        ],
        {
          headers: {
            link: '<https://api.github.com/placeholder>; rel="next"',
          },
        }
      )
    );
    vi.stubGlobal('fetch', fetcher);
    const page = await fetchReleasePage(1);
    expect(fetcher).toHaveBeenCalledWith(
      RELEASES_API + '?per_page=100&page=1',
      { credentials: 'omit', referrerPolicy: 'no-referrer' }
    );
    expect(page.releases.map((r) => r.html_url)).toEqual([
      PROJECT_URL + '/releases/tag/venaryo-v1.2.3',
    ]);
    expect(page.hasNextPage).toBe(true);
  });

  it('returns an empty list before publication and distinguishes an API error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
    );
    expect(await fetchReleasePage(1)).toEqual({
      releases: [],
      hasNextPage: false,
    });
    await expect(fetchReleasePage(1)).rejects.toThrow('GitHub');
    await expect(fetchReleasePage(0)).rejects.toThrow('Invalid page');
  });
});
