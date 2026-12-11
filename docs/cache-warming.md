# Proactive catalog and metadata cache warming

Venaryo can keep first-page catalog and title metadata entries warm before a user opens them. This is independent of stream preload and next-episode precache. It never requests streams, media files or subtitle downloads, and uses the existing native manifest, catalog and metadata cache keys, validators, TTLs and locks. Redis is recommended for persistence across application restarts; the same mechanism also works with the native memory backend.

## Enable

In the administrator dashboard's Resources settings, enable proactive cache warming and enter existing configuration aliases. Alternatively set:

```dotenv
VENARYO_CACHE_WARM_ENABLED=true
VENARYO_CACHE_WARM_ALIASES=your-existing-alias
```

The feature is disabled by default, and an empty alias list does nothing. Alias names must already resolve through the existing configuration alias mechanism. No new credentials or access tokens are needed. Restart the application after changing the enable flag or interval. Other limits can be adjusted through runtime settings. The task appears as **Warm catalog and metadata caches** in the native task manager; a pass is requested after the HTTP listener starts.

## Defaults and operation

| Setting | Default |
|---|---:|
| Interval | 120 seconds |
| Outbound request budget | 60 seconds per pass |
| Maximum upstream requests (manifest, catalog, meta combined) | 64 |
| Maximum individual request time | 5 seconds, additionally capped by native timeouts |
| Refresh lead | 300 seconds, capped at one quarter of each resource TTL |
| Catalog first pages per pass | 24 |
| Candidate titles per first page | 4 |
| Distinct metadata titles per pass | 40 |
| Watch-state prioritization | Enabled |

One alias is selected per pass in round-robin order. The first home shelves receive priority and other catalogs rotate. Merged shelves expand into native source catalog requests, without modifying merged pagination state. Catalogs requiring search terms and live TV/guide catalogs are excluded. Recent releases are prioritized when an explicit release date is available; unknown dates retain the native order. Visible unlocked profiles can contribute a small number of favorites and ongoing titles. Hidden/PIN-protected profiles are excluded, as are shared-history profiles whose owner is hidden or locked. Watch-state prioritization can be disabled separately.

Only missing or nearly expired entries are refreshed. Manifests retain the upstream stale-window behavior. Disabled resource caches are respected, including self-caching addons where configured. A failed refresh or a suspiciously empty first page preserves an existing nonempty entry until its original expiry. Request failures trigger bounded per-origin backoff. Background catalog and metadata requests use the existing low-priority lane and run serially; foreground traffic retains its own lane. The task is coordinated as a single replica when Redis is enabled. With a local memory backend, each replica maintains its own cache.

## Limits and monitoring

The request budget is intentionally bounded, not a promise to refresh every enabled catalog before expiry: coverage depends on alias count, TTLs, source response times and configured limits. Do not lower the interval or raise the request limit indiscriminately. The task skips configurations requiring proxy or variant-specific request context; stateful addon presets that can create remote configurations are excluded. Request-dependent addon results are not guaranteed to match a specific client context. Use the explicit opt-in only for configurations appropriate for server-side metadata requests.

Review the native task status and aggregate pass counters in application logs (checked pages/titles, upstream requests, refreshed/reused/failed/skipped). These counters do not contain title names, account names or credentials. Check Redis memory, expiration and cache hit/miss metrics separately; Redis global hit ratio also includes other internal keys. Compare cold and warm navigation latency before increasing the budget. No extra cache database, downloaded media, or new service is required.

Disable the task and restart to roll back the feature. Existing native cache entries continue to expire normally. No database migration is required.
