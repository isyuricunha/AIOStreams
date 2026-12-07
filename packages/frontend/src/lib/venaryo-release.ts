// Only tags issued by Venaryo identify this application's public releases.
const tagPattern =
  /^venaryo-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d{0,5}))?$/;

export type ReleaseChannel = 'stable' | 'rc' | 'dev';

export const PROJECT_URL = 'https://github.com/isyuricunha/Venaryo';
// GitHub's immutable repository ID avoids depending on a slug redirect for API reads.
export const RELEASES_API =
  'https://api.github.com/repositories/1486835197/releases';
export const DOCS_BASE_URL =
  PROJECT_URL + '/blob/Venaryo/packages/docs/content/docs';
export const DOCS_CHANGELOG_URL = PROJECT_URL + '/blob/Venaryo/CHANGELOG.md';

function parts(tag: string) {
  if (!tag || tag.trim() !== tag) return null;
  return tagPattern.exec(tag);
}

export function releaseChannel(tag: string): ReleaseChannel {
  const match = parts(tag);
  return !match ? 'dev' : match[4] === undefined ? 'stable' : 'rc';
}

export function releaseMatchesChannel(
  tag: string,
  channel: ReleaseChannel
): boolean {
  const actual = releaseChannel(tag);
  // A tester can move from a candidate to the matching final release.
  return actual !== 'dev' && (actual === channel || channel === 'rc');
}

export function compareVersions(a: string, b: string): number {
  const left = parts(a);
  const right = parts(b);
  if (!left || !right) return 0;
  for (const index of [1, 2, 3]) {
    const l = BigInt(left[index]);
    const r = BigInt(right[index]);
    if (l !== r) return l > r ? 1 : -1;
  }
  if (left[4] === undefined) return right[4] === undefined ? 0 : 1;
  if (right[4] === undefined) return -1;
  const l = BigInt(left[4]);
  const r = BigInt(right[4]);
  return l === r ? 0 : l > r ? 1 : -1;
}

export type VersionJump = 'major' | 'minor' | 'patch';

export function versionJump(from: string, to: string): VersionJump | null {
  const left = parts(from);
  const right = parts(to);
  if (!left || !right || compareVersions(to, from) <= 0) return null;
  if (left[1] !== right[1]) return 'major';
  return left[2] !== right[2] ? 'minor' : 'patch';
}

export interface GithubRelease {
  id: number;
  tag_name: string;
  published_at: string;
  html_url: string;
  body: string | null;
  name?: string;
}

export interface ReleasePage {
  releases: GithubRelease[];
  hasNextPage: boolean;
}

export function publishedRelease(value: unknown): GithubRelease | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  if (
    v.draft !== false ||
    typeof v.id !== 'number' ||
    typeof v.tag_name !== 'string' ||
    typeof v.published_at !== 'string' ||
    !Number.isFinite(Date.parse(v.published_at))
  )
    return;
  const channel = releaseChannel(v.tag_name);
  if (channel === 'dev' || v.prerelease !== (channel === 'rc')) return;
  return {
    id: v.id,
    tag_name: v.tag_name,
    published_at: v.published_at,
    html_url: PROJECT_URL + '/releases/tag/' + v.tag_name,
    body: typeof v.body === 'string' ? v.body : null,
    name: typeof v.name === 'string' ? v.name : undefined,
  };
}

export async function fetchReleasePage(page: number): Promise<ReleasePage> {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid page');
  const response = await fetch(`${RELEASES_API}?per_page=100&page=${page}`, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? 'GitHub denied the request or the rate limit was reached.'
        : `HTTP ${response.status}`
    );
  }
  const data: unknown = await response.json();
  if (!Array.isArray(data))
    throw new Error('Unexpected GitHub release response');
  return {
    releases: data.map(publishedRelease).filter((r): r is GithubRelease => !!r),
    hasNextPage: response.headers.get('link')?.includes('rel="next"') ?? false,
  };
}
