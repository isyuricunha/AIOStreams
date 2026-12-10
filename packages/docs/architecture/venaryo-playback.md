# How Venaryo plays a source

Venaryo keeps source resolution, client negotiation, and media processing separate. A playable source does not have to be eligible for FFmpeg. A client that accepts HLS does not necessarily accept the codecs or segment container the server can deliver.

## Direct playback and source order

The [resolver](../../server/src/routes/jellyfin/resolve.ts) returns the configured sources in their native order. The direct path preserves the selected version and its source requirements. Depending on the client and origin, direct HTTP or HTTPS sources may play; an HTTPS page can be prevented from loading insecure media by the browser. Do not weaken browser or server protections to make a source appear supported.

[Source health](../../core/src/playback/health.ts) and the [selection executor](../../core/src/playback/selection-executor.ts) distinguish observations from proof of playback. A bounded probe can tell the server that a prefix was readable; it cannot tell whether a browser will decode the entire movie. Library code supports bounded, concurrent attempts. The [automatic first-Play path](../../server/src/routes/jellyfin/venaryo-native.ts) is deliberately narrower: the first candidate of an eligible movie, one attempt, one in flight, and a 10-second server selection budget and a five-second browser preparation request deadline. The server advertises this native path only to eligible authenticated clients; there is no browser toggle. Header-dependent sources remain outside unnamed preparation until native recovery can reopen them. Manual source selection stays authoritative. A failure is not a reason to rewrite a user's ranking or splice streams together.

For Jellyfin and Venaryo clients, HLS is a transport, not a live-TV signal. A channel is live when its content type, live metadata hint, or program guide identifies it as a channel. On-demand episodes keep their normal duration, seeking, and resume behavior when served through HLS. Archived TV programs are finite too, but this does not change the guide’s existing history or resume policy. The legacy `live` stream-filter category is unchanged. Cached versions use the corrected playback mode when there is enough information to classify them. If a title could be a channel and metadata is unavailable, a refresh keeps the last known mode. Without a known mode, playback remains provisional and can be reclassified when metadata returns. Session IDs, version IDs, and media URLs are unchanged.

## When the web player can use FFmpeg

Direct Play comes first. Processing is enabled by default, but workers start only when a verified plan requires them. A mediated request must come from the authenticated first-party web client on its configured HTTPS origin. The server resolves the exact item/source for the viewer, verifies the source, actual client profile, chosen tracks and available runtime. See the [request handler](../../server/src/routes/jellyfin/venaryo-native.ts) and [eligibility rules](../../server/src/routes/jellyfin/venaryo-native-policy.ts).

The eligible source is a server-resolved public HTTP(S) VOD file on a standard port, not a URL submitted by a client. Signed query strings remain intact. The reader checks public IP addresses at socket lookup, validates each of at most two redirect hops, prohibits HTTPS downgrade, and strips provider headers when crossing origins. Server-resolved supported request headers are scoped to the original HTTPS origin. The first-party browser requests mediated-only versions for finite movies and episodes. Their projected source uses a viewer/item-bound alias that is never a legacy memo pointer, and has no upstream URL or credentials; exact preparation resolves the source afresh and starts managed HLS without attempting native delivery. Native versions retain priority, and the existing automatic leading-movie preparation excludes header-dependent candidates to preserve recovery. Header-only versions can be chosen manually or after native versions are exhausted. The first mediated-only listing lane excludes sources with external subtitle tracks until alias-scoped subtitle delivery is integrated, and known unsupported embedded track layouts, manifest URLs, and records without a confirmed response-header status. Resuming a mediated version waits for the requested position to become available in the growing EVENT playlist with bounded, cancellable manifest polling; it fails over rather than silently starting earlier. Response overrides, HTTP credential forwarding and private-media provider headers remain outside this path. Private addresses, the application's own host, URL userinfo and fragments are rejected. Protected private media uses its separate explicit authorization path. Native mode defaults also apply to those explicitly authorized sources; operator overrides still apply. Live streams, service-bound/proxied sources and unsupported representations remain outside this path. No origin list is required for public addons. A source that is ineligible for mediation can still work directly.

| Mode       | Video                                                                               | Selected audio                                                                        | Output                    |
| ---------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------- |
| Remux      | Copy eligible 8-bit H.264 (BT.709 or fully untagged)                                | Copy compatible mono/stereo AAC-LC, verified 48 kHz AAC-LC 5.1 in MKV/TS, or no audio | MPEG-TS segments over HLS |
| Audio only | Copy eligible H.264                                                                 | Convert mono/stereo AC-3, E-AC-3, FLAC, MP3 or Opus to AAC-LC                         | MPEG-TS HLS               |
| Video only | Convert eligible progressive SDR MPEG-2 in MPEG-TS or HEVC Main in MP4/MKV to H.264 | Copy eligible AAC when present                                                        | MPEG-TS HLS               |
| Full       | Convert eligible progressive SDR MPEG-2 in MPEG-TS or HEVC Main in MP4/MKV to H.264 | Convert eligible AC-3 or E-AC-3 to AAC                                                | MPEG-TS HLS               |

Fully untagged H.264 is eligible for copy-only video paths when the probe positively identifies progressive 8-bit 4:2:0 video and reports no HDR or display transform markers. Missing color metadata remains unknown; remux does not assign a color standard. Partially tagged, conflicting or unsupported color descriptions remain outside this additional lane. This does not relax video encoding requirements. Surround copy requires an explicit positive browser MediaCapabilities AAC-LC six-channel claim and a declared channel limit of at least six; the exact source probe must identify layout `5.1` at 48 kHz. Audio-only can also convert verified AC-3/E-AC-3 48 kHz `5.1(side)` in MKV/TS/MP4 to 384 kb/s AAC-LC 5.1 for the same explicit client claim. The two surround channels are mapped individually to AAC back-channel labels; the remaining four channels are mapped identically, with no downmix. DTS core (explicit `DTS` profile) and TrueHD with the same measured 48 kHz six-channel side layout are additionally eligible in Matroska only. DTS-HD and other DTS profiles are excluded. This is lossy audio encoding, not preservation of lossless TrueHD, Dolby object metadata, or Atmos. MP4 surround AAC copy, other MP4 surround codecs, alternate layouts, unknown metadata, and full surround encoding remain excluded. The claim concerns decoding, not the physical speaker configuration. The focused browser smoke `--audio-repair-surround` checks the actual six-channel decoder claim, one repair request, timeline continuation, and AAC decoding with locally generated MP4 AC-3/HLS media and a fixture API; the exact-source planner/worker integration separately verifies individual channel tones and identical decoded video frames. These are candidate shapes, not sufficient conditions. The exact probe and plan also enforce dimensions, profile, track selection, color information, and client capabilities. For multiple audio tracks, the managed path honors an explicit observed stream index or a unique positively declared default when every default flag is known. Ambiguous defaults and incompatible selected tracks are declined rather than substituted. Original-byte relay remains restricted to at most one audio track and no embedded subtitles. Named managed playback can omit positively observed optional SubRip tracks in MKV only when the first-party client explicitly reports the effective subtitles-off preference. Both default and forced flags must be false for every embedded subtitle, in accordance with the distinction in [RFC 9559](https://www.rfc-editor.org/rfc/rfc9559.html). Automatic preparation, selected/default/forced subtitles, unknown dispositions, ASS/PGS and other embedded formats remain outside this omission path. The output contains no embedded subtitle track; this is not subtitle extraction or switching support. External subtitle behavior is unchanged. The focused built-web smoke can be run with `.github/scripts/test-venaryo-browser-startup.py --optional-subtitle-off` using the same prerequisites as the startup regression. This is not a general-purpose HEVC/HDR/4K converter, adaptive bitrate ladder, subtitle burner, or hardware encoder service. The first-party path does not make those promises for external Jellyfin clients.

## Internal subtitle extraction (not yet negotiated)

The core worker supports an opt-in experimental SubRip extraction primitive for an exact selected MKV text track and copy-only MPEG-TS HLS. A single FFmpeg process maps video/audio to the existing bounded HLS sink and the selected subtitle to a separate WebVTT stdout output. No second full-source scan or additional media job is required. The additional output is capped at 1 MiB, reserved from the existing total output budget, and shares the same input, cancellation and process lifetime. Only a complete UTF-8 output with the expected WebVTT header is retained as the fixed internal `subtitle.vtt` artifact after successful worker completion. The artifact is removed with the job and is not in the HTTP asset allowlist. See [FFmpeg stream selection](https://ffmpeg.org/ffmpeg.html#Stream-selection) and the [WebVTT specification](https://www.w3.org/TR/webvtt1/).

The focused worker test verifies exact stream selection, byte-identical HLS segments, cue spacing/durations, output limits and artifact cleanup. `.github/scripts/test-venaryo-packaged-media.sh` checks the packaged binary's dual-output behavior. `.github/scripts/test-venaryo-subrip.py` checks the completed WebVTT with the installed Chromium and hls.js/light, including active cues versus decoded frame colors and forward/backward seeks at source timestamp offsets of zero and 2.5 seconds. These synthetic tests do not establish general timeline compatibility. No client or automatic planner opts into this primitive yet. Progressive cue publication, delivery authorization, safe cue handling, timestamp alignment across source variants, forced/default selection and track switching must be validated before exposing it as playback support. In particular, a required subtitle must not be silently absent while the media worker is still running.

## HTTP observations and representation binding

Health probes read a bounded prefix and classify actual bytes rather than trusting a filename or MIME alone. Public HLS playlist prefixes are recognized but are never expanded by this probe or sent to the progressive worker. The observation records only the normalized attachment/inline disposition, not the upstream filename. Attachment delivery is not evidence of an incompatible codec.

For the progressive worker, a strong ETag is preferred. Public sources with no ETag may use canonical Last-Modified and Date values separated by at least 60 seconds, following [RFC 9110 §8.8.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.2.2). A conditional request is scoped to the exact final URL, and every read checks the original validator, length and range boundaries. A changed or missing validator fails closed. HTTP validators are origin assertions, not cryptographic content hashes: a provider that incorrectly reuses a modification timestamp for a different representation can evade date validation. Explicit/private grants still require strong ETags. For named public playback, an ignored range or missing strong validator permits one fresh, authorized full GET with a known positive Content-Length. A single-response, anonymous temporary spool supplies bytes on demand to the existing exact FFprobe/FFmpeg path; no ranges are assembled from separate representations. The metadata probe cannot read beyond its bounded prefix window, and the remaining bytes become accessible only when the worker starts. One spool is allowed per runtime, subject to the configured input limit, aggregate output budget, free-space reserve, cancellation and read deadlines. No spool is opened during automatic preflight or Stream Health probing. Unknown-length responses, media requiring distant metadata beyond the probe window, manifests and unsupported formats remain ineligible.

Named preparation logs distinguish upstream access denial, missing resources, HTTP status errors, HTML/JSON error documents, ignored or invalid ranges, missing or changed validators, timeouts, transport failures and unsupported media. These diagnostics are fixed reason codes, not provider messages, URLs or credentials. An inconclusive opening is not proof that the source is absent.

## Operator controls

| Setting                                                                                              | What to expect                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VENARYO_HTTP_PLAYBACK_ENABLED`                                                                      | On by default. Disabling it is an operator override; enabling it alone grants no access.                                                                                         |
| `VENARYO_HTTP_PLAYBACK_ORIGINS`                                                                      | Empty by default. Public addon streams require no entry. Optional exact private-media grants or origin-specific, independently verified CA certificates.                                                    |
| `VENARYO_MEDIA_TLS_COMPATIBILITY` | Off by default. One certificate-error retry for eligible public media without reusable authorization headers; origin identity is not verified during fallback. |
| `VENARYO_SOFTWARE_TRANSCODE_MODES`                                                                   | Defaults to all three exact modes: `audio-only`, `video-only`, and `full`. An empty list allows remux only. The first two together do not authorize the third.                   |
| `VENARYO_AUTO_MEDIATED_SELECTION_ENABLED`                                                            | On by default. With matching client capabilities and an eligible source, prepares a possible remux for the leading movie source. It does not enable automatic software encoding. |
| `VENARYO_FFMPEG_MAX_CONCURRENT`, `VENARYO_FFMPEG_MAX_INPUT_BYTES`, `VENARYO_FFMPEG_MAX_OUTPUT_BYTES` | Default: one active job, 8 GiB of input, 6 GiB of cumulative output per job. Temporary filesystem headroom is checked before work and while writing. Size budgets are not bitrate targets.                                                             |

See the [full configuration reference](../content/docs/configuration/environment-variables.mdx) and [image notes](venaryo-runtime-packaging.md). Process and session state are local; do not assume another replica can serve the next segment. On a failed attempt, use an eligible alternate source or the client's existing direct path where available. Opening a direct stream and fetching a playlist are not evidence that a conversion completed.

## Measure playback

Use an owned test clip with known duration, tracks, and codec details. Keep the client/version, source, machine, settings, and network path fixed. Measure direct, remux, and each supported encode mode separately. Record whether the run was cold or warm and how many repetitions were included.

1. Play through the first-party browser. Measure from pressing Play to the first moving frame. Record mode and whether a worker actually started.
2. Check audio/video sync, then seek to a known point. Stop, reopen, and verify that the client resumes at the saved position. Check that a fresh title starts at its beginning.
3. Check whether the worker and temporary output are released on stop, error, and disconnect. Compare CPU, memory, and disk output to direct playback under the same conditions.
4. Report observed startup and seek times with sample counts. Use percentiles only when the sample supports them. Separate failed attempts and unsupported cases from slow successful attempts; redact source URLs and credentials.

Native license, codec, and architecture checks tell you whether a runtime _can_ perform a conversion. Only actual playback tests show what a user sees.

### Reading first-party browser startup logs

Filter for event=playback_attempt. Use the browser's attemptId to group its
observations, and selectionId to find the earlier selection. Two tabs and a
replay of the same version receive independent receipts. Observations are
best-effort and cannot create a watch session or mark the app offline.

- client-startup-delayed means no first playback notification after 30 seconds.
  The player keeps waiting and offers another version. A later start or real
  failure can be recorded on the same attempt.
- client-reported-start requires playback, not preparation or metadata.
- client-reported-failure indicates a terminal native or HLS engine error.
  Native network, decode and unusable source are distinct findings: an unusable
  source alone does not prove a codec mismatch or an HTTP status.
- client-renderer-fallback means a prepared HLS renderer handed control back to
  native selection. It does not establish that the source itself failed.
  Failed renewal before playback uses hls-lease-renewal-failed. The same reason
  can appear as a terminal failure when a named source's remux cannot play and
  its renderer chain is exhausted. Cancelling or leaving a player never emits
  that reason.

Only a numeric HTTP error status supplied by an actual HLS network failure is
reported. No source URLs, headers, provider messages, or raw viewer/session/item
identifiers enter the log. If no receipt arrives or the client goes offline,
you may only see the selection.

### Original-byte HTTPS relay

When the built-in browser rejects a finite, public source, named preparation can prefer a protected original-byte relay or choose managed HLS from the same verified observation, without resolving or probing an ineligible source twice. Older servers keep the legacy named HLS protocol. It is deliberately limited to exact FFprobe-verified progressive MP4 with H.264 video and zero or one compatible AAC audio track, and an explicit browser codec profile. The server returns a same-origin, session-scoped MP4 asset, never a raw URL submitted by the client. No FFmpeg encoding or remux job is started. The existing reader enforces representation stability, restricted DNS, redirect and header policies; sequential inputs remain subject to existing limits. Delivery supports full and single byte ranges, normalizes MIME and disposition, rejects multi-range requests and bounds each upstream read. Cookie access, profile entitlement, lease renewal, expiry and logout follow the managed playback session rules. On startup failure, the browser waits for the relay grant to retire, preserves pause and seek intent, and tries existing managed HLS conversion once. If preparation is unavailable, the original native failure is preserved for version recovery. Other formats and running playback recovery remain subject to the existing compatibility and failover constraints.

### Startup retry, distinct versions and discovery refresh

A compatible first-party browser may retry a finite native version once after an ambiguous startup or transient network failure. The retry makes a new authenticated named PlaybackInfo request instead of reusing the browser query result, accepts only the exact selected source and a valid playback session, and preserves the latest pause and seek intent. It is bounded to eight seconds and cancelled when the playback action changes. Known access denial, missing media, rate limits, decoding failures and lease failures do not qualify. A new PlaybackInfo response may still contain the same provider URL: this is not a guarantee of signed URL renewal. An unsuccessful retry falls through to existing recovery. Automatic version selection remembers failures for 60 seconds with bounded storage; manual selection remains available.

The server advertises distinctHttpVersions support for the optional VenaryoDistinctHttpVersions listing flag. Authenticated, non-playing, unnamed HTTP version lists may collapse structurally equivalent direct records, keeping the first ranked record. Identity fields and list positions are ignored, but complete URLs, query strings, headers, labels, metadata, subtitles and delivery properties must agree. Live, mediated, proxied and non-HTTP versions are not collapsed. Original playback memo IDs remain valid; existing clients and download requests retain their established behavior. Identical-looking names alone are not evidence of duplication.

An explicit authenticated version-list Refresh bypasses the aggregate pipeline result cache and updates the result using the existing per-addon cache and concurrency controls. Ordinary requests retain their cache semantics. This permits discovery to recover after a partial result without evicting successful addon responses. It does not implement progressive discovery or guarantee availability of a timed-out provider. Addon error diagnostics distinguish timeouts and HTTP failures without logging raw provider messages in the fetcher.

The browser regression in .github/scripts/test-venaryo-browser-startup.py --named-retry verifies recovery with a changed descriptor and session, and bounded termination when the failure persists. Server unit tests cover exact-equivalence filtering and the explicit refresh option. Real provider behavior must be verified separately; the synthetic fixture is not proof that two configured addon installations return identical URLs.

### Recovery of transient empty discovery results

The stream pipeline records an internal transient-discovery observation when an addon request ends with a classified timeout, network failure or HTTP 5xx. The observation limits aggregate-cache and Jellyfin list reuse to at most ten seconds (or the configured lower TTL). A normal empty result, HTTP 4xx, parse error or an intentional early exit does not by itself shorten reuse. The existing four-hour session and pointer lifetimes are unchanged; shorter reuse is not session expiry, eviction of a successful per-addon cache, or an instruction to restart playback.

Manifest initialization failures now participate in the same transient-discovery observation when a potentially stream-capable addon fails with a timeout, network error or HTTP 5xx. Negative manifest cache entries retain HTTP status, so a cached access denial is not mislabeled as a transient network failure. Configured resource exclusions and policy validation failures remain excluded. The aggregate cache key includes the eligible addon set and incomplete-manifest state, so a recovered addon cannot inherit an aggregate response built while it was absent. Transient negative manifest entries use the shorter of the configured failure TTL and ten seconds, aligning their retry window with the discovery list. Non-transient manifest backoff, distributed request locks, and successful per-addon cache lifetimes are unchanged. Recovery occurs on subsequent discovery requests, without restarting the server or invalidating active playback sessions.

The authenticated, unnamed, non-playing version listing can opt into `VenaryoDiscoveryStatus` when the server advertises `discoveryStatus`. A true `VenaryoDiscoveryRetryable` response is advisory and contains no provider identity or error details. Existing clients and downloads do not receive the additional field without negotiation. The first-party version picker does not reuse a transient preloaded result beyond ten seconds. When an empty transient list remains open, it schedules one explicit refresh after ten seconds, cancelling the timer on close, item/account change, or another request taking over. Persistent failures do not create a polling loop. Nonempty lists are not automatically replaced. Active playback is never restarted by this mechanism. A provider may optionally return the boolean `venaryoDiscoveryIncomplete: true` alongside its standard `streams` array. The wrapper retains the usable streams without writing the partial response to the per-addon stream cache; the aggregate and listing reuse windows are shortened through the existing retryable-discovery status. Legacy responses require no changes. A subsequent user-initiated listing can recover normally. For authenticated observed parallel listings, a process-local, size-bounded 20-second snapshot of complete raw addon results may be consumed once on explicit refresh after a transient failure. The existing filtering and ranking pipeline runs again; incomplete providers are queried normally. Dynamic/grouped fetching, named renewal, and pre-caching never use these snapshots. This is bounded recovery, not streaming/progressive discovery or signed URL renewal.

Tests cover expiry independently of session pointers, hidden addon errors, native response compatibility and retry cancellation. The built-web fixture `.github/scripts/test-venaryo-browser-startup.py --discovery-retry` exercises recovery and a persistent empty response in Chromium using local synthetic media.

### Negotiated discovery progress

The first-party version picker can negotiate `VenaryoDiscoveryProgress` on
an authenticated, unnamed, non-playing POST PlaybackInfo request when
`discoveryProgress` is advertised. During an actual stream pipeline run,
the response can use newline-delimited JSON with advisory `progress`
frames (phase, settled addon count and eligible addon count) followed by
one `result` frame containing the ordinary complete PlaybackInfo response.
A cache hit, inline stream list or coalesced request may return normal JSON
without progress frames. Native clients, named playback and downloads keep
the existing JSON contract. Frames contain no addon identities, URLs or
provisional sources. Early exits may finish with fewer settled addons than
the eligible count.

The picker shares the observation with the Play action's existing request.
Progress is not stored in the playback query cache. The response writer
stops observations on disconnect, respects backpressure and bounds progress
frames; the reader bounds response size and rejects incomplete final
envelopes. Existing upstream request deadlines and lock/cache ownership
remain unchanged. Abandoning a client observer is not cancellation of a
shared server pipeline.

This is discovery progress, not early playable source publication. Native
global SEL filtering, ranking, limits, duplicate resolution and service
wrapping require a complete candidate set; no provisional source is made
playable before those checks. See the compiled browser regression
`.github/scripts/test-venaryo-browser-startup.py --discovery-progress` and
the [TanStack query cancellation contract](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation).

### Scoped native descriptor renewal

An eligible first-party HTTPS browser can negotiate `renewSource` and set
`VenaryoRenewSource` on a one-shot named startup or running transport retry.
The native source must already belong to the authenticated playback memo.
The server obtains the addon instance from internal source provenance, never
from a client-supplied URL or addon identifier. A fresh lookup bypasses
the aggregate pipeline cache and the selected addon's stream cache, without
force-refreshing other addons. Other cache misses can still require ordinary
addon requests. The existing complete filtering, ranking and limiting
pipeline remains in effect; the special run does not replace the ordinary
aggregate result cache.

Strict refresh requests coalesce in-flight work but do not reuse a completed
memory-lock result. They do not fall back to stale cached results or continue
as a new background request. A successful resource response updates the
ordinary per-addon cache. The previous holder's delayed release cannot
erase a newer lock.

Only a unique, plain direct finite HTTPS representation is eligible for
replacement. The provider instance, origin, file metadata, container and
stream-provided subtitles must agree. The resource identity is either
the documented S3 SigV4 object locator (including all non-signing query
parameters) or the same path with matching provider-declared filename,
OpenSubtitles-style video hash and positive byte size. These are identity
hints, not cryptographic verification of media bytes or proof that a newly
returned URL is playable. The implementation never signs, edits or guesses
a provider credential. Ambiguity, changed content evidence, missing
provenance, header-dependent media, live media or a failed refresh leave
the normal retry path unchanged. HLS renewal is limited to an explicitly
versioned S3 SigV4 manifest locator with the same version ID and all other
non-signing parameters. Arbitrary playlists, DASH, unversioned manifests,
and changing or ambiguous locators are excluded. An immutable manifest
does not prove segment availability; the browser must verify playback.
The worker, relay and probe allowlists remain unchanged.

After rechecking the original memo/session, the server projects the new
provider URL only into that named browser response, retaining the original
source ID, track metadata and session. It does not publish replacement
legacy memo pointers or change other players. The browser's existing
eight-second retry deadline and ownership checks still apply;
abandoning the client does not cancel shared native addon work. Per process,
at most two renewal pipelines run at once; an account/config/title/addon
combination has a thirty-second cooldown after completion, with at most
256 tracked keys. A running finite browser source can request a fresh
descriptor after an observed transport failure, including an HLS 403,
404 or 410. These statuses do not prove expiry. Sign-in failures, rate
limits, media decode errors and managed lease failures do not trigger
this renewal. The server must explicitly confirm a successful replacement
with `VenaryoSourceRenewed: true`, and the client must receive a different
effective direct URL for the exact source. Otherwise the ordinary
recovery path applies. The startup retry policy is unchanged. This does
not establish universal renewal for opaque addon URLs or header-mediated
sources, renew individual segment credentials, or bypass access controls.

See the [S3 SigV4 query authentication contract](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html).
The local synthetic HTTP addon regression exercises an actual cached
response, fresh request, upstream failure and the lock handoff. The browser
fixture `--named-retry` verifies negotiated retry and seek preservation;
provider-specific production playback remains a separate verification.

### Browser VOD progress watchdog

For remote, finite VOD opened in the integrated browser renderer, the
progress watchdog replaces the legacy waiting-event stall timer. The clock
is sampled once per second after actual playback has started. Twenty
seconds of continuous observation without at least 100 ms accumulated
forward movement constitutes a local stall observation, not a server-side
source health verdict. Backward jumps, seeks, pauses, hidden documents,
long timer scheduling gaps, unknown durations and the final second of the
media interrupt observation. The timer and listeners are scoped to each
loaded resource and removed on detach. The browser media clock, not
buffered byte counts, is authoritative for this decision.

With failover enabled, the first observed stall may reopen the same source
at its observed position, retaining the pause intent, audio/subtitle
selection and playback rate. After any asynchronous media authorization,
the controller rechecks the actual reported clock and user intent before
opening; a new pause, seek or resumed clock cancels automatic reopening.
An additional observed stall after the reopen offers manual retry for
a named/manual selection. An eligible unnamed automatic selection may
instead use the bounded alternate policy described below. If the stalled
clock advances again, the watchdog's own error is cleared. Existing terminal-error and native
client behavior are unchanged.

This lane excludes live channels, downloaded/local media, external or host
players, parties, YouTube, torrent-engine playback, prepared or
mediation-only sources and server-transcoding sources. A normal direct
source can still reach the existing browser fallback. Hidden-tab/PiP
watchdog recovery, unknown-duration sources, prepared managed-session
recovery and cross-version recovery on ambiguous stalls require separate
validation. A media clock that advances despite a frozen picture is not
detected by this watchdog.

References: [HTML media events and state](https://html.spec.whatwg.org/multipage/media.html),
[Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API).
Run `test:venaryo` for observation and intent tests and
`.github/scripts/test-venaryo-browser-startup.py --progress-watchdog`
for an actual HTTPS HLS fixture with withheld segments. The browser test
checks that a paused video is not reopened, a continuously stalled video
reopens once and its first resumed fragment does not start at zero.

### Concurrent playback fixtures and opaque source links

The browser router preserves unquoted decimal-only 32-character hexadecimal
identifiers in the source, picker and playlist search parameters. TanStack's
default search parser otherwise treats some of these opaque values as numbers,
losing identity through JavaScript precision. Other parameter parsing retains
the library's default behavior, including quoted values and repeated fields.

Run `.github/scripts/test-venaryo-multi-playback.py` after building the web
client, using the same local Chromium, aiohttp and FFmpeg prerequisites as
the browser startup regression. The fixture generates three independent
75-second media assets: 720p H.264/AAC MP4, 360p VP9/Opus WebM and 1080p
H.264/AAC MPEG-TS HLS. It verifies their actual codec and resolution using
FFprobe, then exercises the compiled SPA over loopback HTTPS with isolated
browser contexts and decimal-only source IDs. It measures first playback,
decoded frames and 25 seconds of concurrent clock advancement, independent
pause/resume, forward/backward seeking, Range requests and end of playback.
Fixture files are temporary and no provider or production account is used.
This does not measure production gateway throughput or concurrent managed
transcoding capacity. The test API is simulated, not a real server deployment.

See [TanStack Router custom search parameter serialization](https://tanstack.com/router/latest/docs/guide/custom-search-param-serialization),
[HTML media playback quality](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/getVideoPlaybackQuality)
and the [FFmpeg format documentation](https://ffmpeg.org/ffmpeg-formats.html).


### Persistent stalls and scoped alternate selection

An unnamed automatic browser VOD selection may advance once after a second
observed stall, after its same-source reopen has actually started. A named
source, explicit in-page override, party/playlist, mini player, prepared
session, engine playback or server conversion is not eligible for this new
lane. The existing failover setting remains authoritative. The candidate
must be later in the existing ranked list, have a unique identity, be a
different plain direct remote HTTP(S) address with direct-play support,
and declare a finite duration within two seconds of the observed media
duration. Audio/subtitle stream metadata must match, including declared
forced/default flags. A user-picked audio/subtitle track or non-default
playback rate declines the automatic transition. These are conservative
metadata checks, not proof of equal content, track layouts or provider health.

The lookup shares the authenticated PlaybackInfo query rather than force
refreshing every addon. Its ten-second attempt deadline and abort signal
bound the acceptance of the result; it does not cancel shared work owned
by another query consumer. The active playback object, client, item, source,
mount, media clock, pause/seek intent and renderer generation are rechecked
before changing playback. A late response cannot navigate a different
player. The alternative opens as a named version at the observed clock,
so further ambiguous stalls cannot cause automatic chained transitions.
If there is no eligible alternative, the existing same-source manual retry
is offered. Other terminal-error handling is still governed by existing
failover policy; its asynchronous next-version lookup now also rechecks
ownership. An ambiguous stall does not blacklist a source.

Run `.github/scripts/test-venaryo-browser-startup.py --persistent-stall`
against the compiled web app. The fixture withholds actual HLS segments at
two successive playback positions, then offers a separate MP4 representation
of the same synthetic content. It verifies decoded playback after one
same-source reopen and a single alternate selection, and verifies that
the explicitly named choice remains on its original version. Unit tests
cover duration/track/delivery exclusions, ranking, ambiguity and late-result
ownership. This does not establish arbitrary provider timeline equivalence
or recovery for managed FFmpeg sessions.

### Paused recovery of an accepted preparation

If an already-playing automatic HLS grant fails, the existing bounded
same-source retry carries the latest requested position and explicit pause
intent into the native player. It does not claim the retired grant again.
The action ownership check and the failover preference remain authoritative.
A recovered paused browser VOD can expose its picture and controls once
current frame data is available at the requested position (within 250 ms,
not during a seek). This is distinct from the `playing` event: a ready
paused frame does not report a playback start or a successful source.

Run `.github/scripts/test-venaryo-browser-startup.py --prepared-recovery`
against the built web app. Isolated browser contexts exercise a synthetic
HTTPS HLS grant that fails its lease renewal while playing and while paused,
checking one release, the exact native source, resumed position, visible
Play controls, continued pause and subsequent clock advancement. The fixture
accelerates the lease renewal timer only. Native playback start reporting
must wait for actual playback. See the
[HTML media ready states](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/readyState)
and [seeked event](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/seeked_event).
This is a client integration test with generated media and a simulated
API, not a real FFmpeg worker termination test. Silent managed stalls,
track/rate preservation across a new player instance, broader URL renewal,
and concurrent conversion resource limits remain separate validation work.

### Observed stalls in managed VOD

The finite browser playback clock watchdog also applies to accepted
automatic preparations and sources that explicitly require mediation.
The same eligibility conditions apply: actual playback has started,
visible page, no pause, seek, end or media error, and a finite known
timeline. The renderer measures position rather than assuming every
`waiting` event means a failure. Growing EVENT packages use the known
title duration, not their temporary published edge. Unknown duration
does not qualify as a confirmed clock stall.

A single same-source reopen uses the existing bounded recovery policy.
A prepared automatic grant is abandoned and its existing exact-source
native handoff is used. For a named managed source, the old grant is
retired before opening a replacement. Its asynchronous DELETE is shared
across superseding loads, including relay-to-conversion fallback; a
cancelled attempt cannot create a replacement after that wait. Release
is best-effort and bounded by the existing authenticated control
request timeout; the server still enforces capacity if cleanup has not
completed. This does not add managed alternate selection to the
ambiguous-stall lane, relax authorization or change the live behavior.

The compiled client integration fixtures
`.github/scripts/test-venaryo-browser-startup.py --managed-stall` and
`--prepared-stall` use a real browser and generated forty-second HLS
media. An EVENT manifest stops growing after four seconds without
reporting a terminal failure. The named case also pauses for twenty-two
seconds and enforces one active grant with delayed retirement. Both
require actual resumed clock advancement, not just a successful request.
These use a simulated API; they do not exercise a production worker
failure or establish equivalent timelines across different providers.

The core regression `two concurrent 720p conversion jobs enforce capacity
and leave no artifacts` uses two real FFmpeg jobs in one isolated
HlsWorker (720p, 24 fps, twelve seconds, MPEG-2 SDR with AAC and AC-3).
It requires two playable packages, all 288 decoded video frames per
package, decodable AAC, rejection of a third job and retained-artifact
overflow, successful slot reuse and an empty staging directory after
release. No production concurrency limit is changed. This synthetic
benchmark does not establish sustained throughput for arbitrary content
or networks. See [HTML media currentTime](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentTime)
and the [hls.js API](https://hlsjs.video-dev.org/api-docs/hls.js.hls).

### Exact-source recovery preferences

Same-source browser reopen and authorized prepared-to-native or refreshed
descriptor handoff carry playback rate, matching audio and subtitle
identities and explicit subtitle-off intent. The renderer applies rate
when it actually loads the replacement media, including asynchronously
prepared HLS. A track is restored only when the identifier and matching
observed metadata agree uniquely; ambiguous or absent tracks follow the
normal language and forced-subtitle policy. A late matching server subtitle
can be restored when it arrives. Unknown subtitle discovery is distinct
from explicitly switching subtitles off. Local added subtitle files and
retimed copies are not transferred as files to a new renderer. This is
not a cross-provider or arbitrary cross-engine track mapping.

Run `.github/scripts/test-venaryo-browser-startup.py --running-renewal`
for a real Chromium HLS fragment-denial test with a simulated negotiated
API. The first playlist initially advances normally; a later segment
returns HTTP 403. The test requires a single renewed descriptor, a first
actual playing report near the previous clock, the same source, resumed
clock advancement, 1.25x rate and a restored selected external subtitle.
The browser may prefetch an earlier segment without replaying from zero.
`--prepared-recovery` additionally verifies rate in paused and playing
prepared-to-native recovery. Unit tests cover unique matching track
facts, explicit subtitle-off, delayed listings and rejection of
unconfirmed renewals. Real multi-audio selection across different
renderers, production addon expiry and long provider sessions remain
separate validation requirements.

See the [HTML media playback rate contract](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/playbackRate)
and the [S3 presigned URL expiry behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html).
