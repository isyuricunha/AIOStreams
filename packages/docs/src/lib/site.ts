/** Canonical origin. Also the `metadataBase` every relative URL resolves against. */
export const SITE_URL = new URL(
  process.env.VENARYO_DOCS_ORIGIN || 'http://localhost:3000'
).origin;

/**
 * Absolute canonical URL for a route.
 */
export function canonical(path: string): string {
  return new URL(path.endsWith('/') ? path : `${path}/`, SITE_URL).href;
}

export const sharedOpenGraph = {
  type: 'website',
  siteName: 'Venaryo',
  locale: 'en_US',
  images: '/og/site.webp?v=2',
} as const;
