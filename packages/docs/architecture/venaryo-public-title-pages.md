# Public title sharing

Public title pages are an optional, metadata-only presentation of films and
series. They are independent of Jellyfin and Stremio playback routes.

## Enable and share

Enable **Public title sharing** in the administrator's Branding settings, or
set `VENARYO_PUBLIC_TITLE_PAGES=true` using the normal runtime configuration
mechanism. It defaults to false. Jellyfin must be enabled and `BASE_URL` must
be an absolute HTTP(S) origin with no path, credentials, query or fragment.
Use the public HTTPS origin in production.

The compatible web client discovers the optional `publicTitlePages`
capability and `publicTitleOrigin` in System/Info/Public. The title's Share
action uses the native share sheet or copies the canonical link. Examples:

- `/title/movie/tt0133093`
- `/title/series/tt0944947`

No account, profile, session, playback source, watch position or configuration
identifier is included. Public titles are identified by canonical IMDb IDs,
not by a user's catalog membership. A shared link does not promise that an
account has a compatible source. The first version does not expose sharing for
items without an IMDb ID, collections, live channels, or individual episodes.

## Public metadata and presentation

The public route uses the same public Cinemeta metadata endpoint family used
by the existing IMDb metadata service, through a dedicated bounded loader.
Only a fixed metadata origin and strictly validated movie/series IMDb IDs are
accepted; no request cookies, authorization, custom addon URLs or user
configuration are consulted. Redirects are refused. Each response has a
five-second deadline and a 1 MiB decoded body limit. Concurrent lookups are
limited to four distinct titles per process, identical pending lookups
coalesce, and the cache keeps at most 256 projected entries (five minutes
for successful results and thirty seconds for missing titles).

The explicit projection retains only the title, synopsis, release/runtime,
available rating/certification, genres, cast, and up to 500 distinct episode
names/numbers. It drops streams, links, arbitrary thumbnails, and other
provider fields. Only canonical public Metahub HTTPS poster/background URLs
for the exact IMDb title are permitted; the server never fetches or relays
artwork. The Portuguese UI does not translate upstream metadata, which may
be supplied in English.

The server-rendered responsive HTML contains Open Graph title, description,
canonical URL and poster when available. Actual preview rendering and cache
retention are controlled by the recipient's messaging application. The page
is not a catalog, search API, or availability check. It requests no media.
It always sends noindex/nofollow, no-store, restrictive CSP, no-referrer,
nosniff and frame denial. Noindex is advisory, not access control. Public
metadata and share previews may be copied or cached by other parties.

## Authentication and compatibility

The Enter to watch action opens the normal Jellyfin web sign-in using only
the deterministic native packed IMDb movie/series item ID as a return target.
The first-party web client validates that target, retains it through the
existing login and PIN/profile-selection flow, then consumes it once the
normal session is ready. It opens the title, not a player or source list.
No auth decisions or permissions are changed. Existing client preferences
and private metadata resolution still apply. The destination is the native
IMDb identity; a configuration without matching metadata support may not
resolve that title. Clients that do not advertise the feature are unchanged.

The public route is disabled by the operator independently of playback and
does not modify existing Jellyfin/Stremio routes or grant anonymous access.
See the [Stremio metadata contract](https://stremio.github.io/stremio-addon-sdk/api/responses/meta.html),
[Open Graph protocol](https://ogp.me/), and
[Content Security Policy reference](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy).

## Validation

The route tests exercise opt-in behavior, exact metadata identity, bounded
reads/concurrency/cache, ignored forwarding headers and query input, escaping,
and absence of provider secrets/streams. Web tests validate share URLs and
return-target restrictions. After building core, server and web, run
`.github/scripts/test-venaryo-public-title.py` with Playwright, aiohttp and a
supported Chromium binary. The local fixture exercises desktop/mobile
layout, Open Graph, clipboard, sign-in, the PIN picker, the authenticated
title route, and the signed-in Share action. These tests do not use real
accounts or establish the appearance of previews in external apps.
