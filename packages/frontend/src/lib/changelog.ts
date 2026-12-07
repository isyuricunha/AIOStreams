import { hasConfigSessionCookie } from './api';
export * from './venaryo-release';

import type { GithubRelease } from './venaryo-release';

export type DocsChangelogEntry = {
  version: string;
  title: string;
  url: string;
  description: null;
};

// Use the same filtered release feed as the update list, not the upstream docs site.
export function releaseNotes(releases: GithubRelease[]): DocsChangelogEntry[] {
  return releases.map((release) => ({
    version: release.tag_name,
    title: release.name || release.tag_name,
    url: release.html_url,
    description: null,
  }));
}

export function findDocsEntry(entries: DocsChangelogEntry[], version: string) {
  return entries.find((entry) => entry.version === version);
}

export function docsEntryUrl(entry: DocsChangelogEntry): string {
  return entry.url;
}

const LAST_SEEN_KEY = 'aiostreams-last-seen-version';

/**
 * Keys the SPA wrote before the last-seen record existed. `aiostreams-user-data`
 * is deliberately absent: the draft migration deletes it during boot, before
 * any of this can run.
 */
const EARLIER_VISIT_KEYS = [
  'aiostreams-first-time',
  'aiostreams-mode',
  'aiostreams-template-inputs',
  'aiostreams-custom-templates',
];

const CONFIGURE_URL =
  /stremio\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/.*\/configure/;

/**
 * Whether this browser has been here on an older version. Every signal is
 * readable on the first render, unlike the resolved config identity, which
 * arrives from the session restore long after the decision has to be made.
 */
export function hasEarlierVisit(): boolean {
  try {
    if (hasConfigSessionCookie()) return true;
    if (
      typeof window !== 'undefined' &&
      CONFIGURE_URL.test(window.location.pathname)
    ) {
      return true;
    }
    return EARLIER_VISIT_KEYS.some((key) => localStorage.getItem(key) !== null);
  } catch {
    return false;
  }
}

export function getLastSeenVersion(): string | null {
  try {
    return localStorage.getItem(LAST_SEEN_KEY);
  } catch {
    return null;
  }
}

export function setLastSeenVersion(version: string): void {
  try {
    localStorage.setItem(LAST_SEEN_KEY, version);
  } catch {
    // Private mode or blocked storage; the notice simply shows again.
  }
}
