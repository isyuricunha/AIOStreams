# How Venaryo plays a source

Venaryo keeps source resolution, client negotiation, and media processing separate. A playable source does not have to be eligible for FFmpeg. A client that accepts HLS does not necessarily accept the codecs or segment container the server can deliver.

## Direct playback and source order

The [resolver](../../server/src/routes/jellyfin/resolve.ts) returns the configured sources in their native order. The direct path preserves the selected version and its source requirements. Depending on the client and origin, direct HTTP or HTTPS sources may play; an HTTPS page can be prevented from loading insecure media by the browser. Do not weaken browser or server protections to make a source appear supported.

[Source health](../../core/src/playback/health.ts) and the [selection executor](../../core/src/playback/selection-executor.ts) distinguish observations from proof of playback. A bounded probe can tell the server that a prefix was readable; it cannot tell whether a browser will decode the entire movie. Library code supports bounded, concurrent attempts. The [automatic first-Play path](../../server/src/routes/jellyfin/venaryo-native.ts) is deliberately narrower: the first candidate of an eligible movie, one attempt, one in flight, and a 10-second server selection budget and a five-second browser preparation request deadline. The server advertises this native path only to eligible authenticated clients; there is no browser toggle. Header-dependent sources remain outside unnamed preparation until native recovery can reopen them. Manual source selection stays authoritative. A failure is not a reason to rewrite a user's ranking or splice streams together.

For Jellyfin and Venaryo clients, HLS is a transport, not a live-TV signal. A channel is live when its content type, live metadata hint, or program guide identifies it as a channel. On-demand episodes keep their normal duration, seeking, and resume behavior when served through HLS. Archived TV programs are finite too, but this does not change the guide’s existing history or resume policy. The legacy `live` stream-filter category is unchanged. Cached versions use the corrected playback mode when there is enough information to classify them. If a title could be a channel and metadata is unavailable, a refresh keeps the last known mode. Without a known mode, playback remains provisional and can be reclassified when metadata returns. Session IDs, version IDs, and media URLs are unchanged.

## When the web player can use FFmpeg

Direct Play comes first. Processing is enabled by default, but workers start only when a verified plan requires them. A mediated request must come from the authenticated first-party web client on its configured HTTPS origin. The server resolves the exact item/source for the viewer, verifies the source, actual client profile, chosen tracks and available runtime. See the [request handler](../../server/src/routes/jellyfin/venaryo-native.ts) and [eligibility rules](../../server/src/routes/jellyfin/venaryo-native-policy.ts).

The eligible source is a server-resolved public HTTP(S) VOD file on a standard port, not a URL submitted by a client. Signed query strings remain intact. The reader checks public IP addresses at socket lookup, validates each of at most two redirect hops, prohibits HTTPS downgrade, and strips provider headers when crossing origins. Server-resolved supported request headers are scoped to the original HTTPS origin. The first-party browser requests mediated-only versions for finite movies and episodes. Their projected source uses a viewer/item-bound alias that is never a legacy memo pointer, and has no upstream URL or credentials; exact preparation resolves the source afresh and starts managed HLS without attempting native delivery. Native versions retain priority, and the existing automatic leading-movie preparation excludes header-dependent candidates to preserve recovery. Header-only versions can be chosen manually or after native versions are exhausted. The first mediated-only listing lane excludes sources with external subtitle tracks until alias-scoped subtitle delivery is integrated, and known unsupported embedded track layouts, manifest URLs, and records without a confirmed response-header status. Resuming a mediated version waits for the requested position to become available in the growing EVENT playlist with bounded, cancellable manifest polling; it fails over rather than silently starting earlier. Response overrides, HTTP credential forwarding and private-media provider headers remain outside this path. Private addresses, the application's own host, URL userinfo and fragments are rejected. Protected private media uses its separate explicit authorization path. Native mode defaults also apply to those explicitly authorized sources; operator overrides still apply. Live streams, service-bound/proxied sources and unsupported representations remain outside this path. No origin list is required for public addons. A source that is ineligible for mediation can still work directly.

| Mode | Video | Selected audio | Output |
| --- | --- | --- | --- |
| Remux | Copy eligible 8-bit H.264 (BT.709 or fully untagged) | Copy compatible mono/stereo AAC-LC, verified 48 kHz AAC-LC 5.1 in MKV/TS, or no audio | MPEG-TS segments over HLS |
| Audio only | Copy eligible H.264 | Convert mono/stereo AC-3, E-AC-3, FLAC, MP3 or Opus to AAC-LC | MPEG-TS HLS |
| Video only | Convert eligible progressive SDR MPEG-2 in MPEG-TS or HEVC Main in MP4/MKV to H.264 | Copy eligible AAC when present | MPEG-TS HLS |
| Full | Convert eligible progressive SDR MPEG-2 in MPEG-TS or HEVC Main in MP4/MKV to H.264 | Convert eligible AC-3 or E-AC-3 to AAC | MPEG-TS HLS |

Fully untagged H.264 is eligible for copy-only video paths when the probe positively identifies progressive 8-bit 4:2:0 video and reports no HDR or display transform markers. Missing color metadata remains unknown; remux does not assign a color standard. Partially tagged, conflicting or unsupported color descriptions remain outside this additional lane. This does not relax video encoding requirements. Surround copy requires an explicit positive browser MediaCapabilities AAC-LC six-channel claim and a declared channel limit of at least six; the exact source probe must identify layout `5.1` at 48 kHz. Audio-only can also convert verified AC-3/E-AC-3 48 kHz `5.1(side)` in MKV/TS to 384 kb/s AAC-LC 5.1 for the same explicit client claim. The two surround channels are mapped individually to AAC back-channel labels; the remaining four channels are mapped identically, with no downmix. DTS core (explicit `DTS` profile) and TrueHD with the same measured 48 kHz six-channel side layout are additionally eligible in Matroska only. DTS-HD and other DTS profiles are excluded. This is lossy audio encoding, not preservation of lossless TrueHD, Dolby object metadata, or Atmos. MP4 surround, alternate layouts, unknown metadata, and full surround encoding remain excluded. The claim concerns decoding, not the physical speaker configuration. These are candidate shapes, not sufficient conditions. The exact probe and plan also enforce dimensions, profile, track selection, color information, and client capabilities. For multiple audio tracks, the managed path honors an explicit observed stream index or a unique positively declared default when every default flag is known. Ambiguous defaults and incompatible selected tracks are declined rather than substituted. Original-byte relay remains restricted to at most one audio track and no embedded subtitles. Named managed playback can omit positively observed optional SubRip tracks in MKV only when the first-party client explicitly reports the effective subtitles-off preference. Both default and forced flags must be false for every embedded subtitle, in accordance with the distinction in [RFC 9559](https://www.rfc-editor.org/rfc/rfc9559.html). Automatic preparation, selected/default/forced subtitles, unknown dispositions, ASS/PGS and other embedded formats remain outside this omission path. The output contains no embedded subtitle track; this is not subtitle extraction or switching support. External subtitle behavior is unchanged. The focused built-web smoke can be run with `.github/scripts/test-venaryo-browser-startup.py --optional-subtitle-off` using the same prerequisites as the startup regression. This is not a general-purpose HEVC/HDR/4K converter, adaptive bitrate ladder, subtitle burner, or hardware encoder service. The first-party path does not make those promises for external Jellyfin clients.

## Internal subtitle extraction (not yet negotiated)

The core worker supports an opt-in experimental SubRip extraction primitive for an exact selected MKV text track and copy-only MPEG-TS HLS. A single FFmpeg process maps video/audio to the existing bounded HLS sink and the selected subtitle to a separate WebVTT stdout output. No second full-source scan or additional media job is required. The additional output is capped at 1 MiB, reserved from the existing total output budget, and shares the same input, cancellation and process lifetime. Only a complete UTF-8 output with the expected WebVTT header is retained as the fixed internal `subtitle.vtt` artifact after successful worker completion. The artifact is removed with the job and is not in the HTTP asset allowlist. See [FFmpeg stream selection](https://ffmpeg.org/ffmpeg.html#Stream-selection) and the [WebVTT specification](https://www.w3.org/TR/webvtt1/).

The focused worker test verifies exact stream selection, byte-identical HLS segments, cue spacing/durations, output limits and artifact cleanup. `.github/scripts/test-venaryo-packaged-media.sh` checks the packaged binary's dual-output behavior. `.github/scripts/test-venaryo-subrip.py` checks the completed WebVTT with the installed Chromium and hls.js/light, including active cues versus decoded frame colors and forward/backward seeks at source timestamp offsets of zero and 2.5 seconds. These synthetic tests do not establish general timeline compatibility. No client or automatic planner opts into this primitive yet. Progressive cue publication, delivery authorization, safe cue handling, timestamp alignment across source variants, forced/default selection and track switching must be validated before exposing it as playback support. In particular, a required subtitle must not be silently absent while the media worker is still running.

## HTTP observations and representation binding

Health probes read a bounded prefix and classify actual bytes rather than trusting a filename or MIME alone. Public HLS playlist prefixes are recognized but are never expanded by this probe or sent to the progressive worker. The observation records only the normalized attachment/inline disposition, not the upstream filename. Attachment delivery is not evidence of an incompatible codec.

For the progressive worker, a strong ETag is preferred. Public sources with no ETag may use canonical Last-Modified and Date values separated by at least 60 seconds, following [RFC 9110 §8.8.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.2.2). A conditional request is scoped to the exact final URL, and every read checks the original validator, length and range boundaries. A changed or missing validator fails closed. HTTP validators are origin assertions, not cryptographic content hashes: a provider that incorrectly reuses a modification timestamp for a different representation can evade date validation. Explicit/private grants still require strong ETags. For named public playback, an ignored range or missing strong validator permits one fresh, authorized full GET with a known positive Content-Length. A single-response, anonymous temporary spool supplies bytes on demand to the existing exact FFprobe/FFmpeg path; no ranges are assembled from separate representations. The metadata probe cannot read beyond its bounded prefix window, and the remaining bytes become accessible only when the worker starts. One spool is allowed per runtime, subject to the configured input limit, aggregate output budget, free-space reserve, cancellation and read deadlines. No spool is opened during automatic preflight or Stream Health probing. Unknown-length responses, media requiring distant metadata beyond the probe window, manifests and unsupported formats remain ineligible.

Named preparation logs distinguish upstream access denial, missing resources, HTTP status errors, HTML/JSON error documents, ignored or invalid ranges, missing or changed validators, timeouts, transport failures and unsupported media. These diagnostics are fixed reason codes, not provider messages, URLs or credentials. An inconclusive opening is not proof that the source is absent.

## Operator controls

| Setting | What to expect |
| --- | --- |
| `VENARYO_HTTP_PLAYBACK_ENABLED` | On by default. Disabling it is an operator override; enabling it alone grants no access. |
| `VENARYO_HTTP_PLAYBACK_ORIGINS` | Empty by default. Public addon streams require no entry. Reserved for explicit grants to the protected private media gateway. |
| `VENARYO_SOFTWARE_TRANSCODE_MODES` | Defaults to all three exact modes: `audio-only`, `video-only`, and `full`. An empty list allows remux only. The first two together do not authorize the third. |
| `VENARYO_AUTO_MEDIATED_SELECTION_ENABLED` | On by default. With matching client capabilities and an eligible source, prepares a possible remux for the leading movie source. It does not enable automatic software encoding. |
| `VENARYO_FFMPEG_MAX_CONCURRENT`, `VENARYO_FFMPEG_MAX_INPUT_BYTES`, `VENARYO_FFMPEG_MAX_OUTPUT_BYTES` | Default: one active job, 2 GiB of input, 512 MiB of cumulative output per job. Size budgets are not bitrate targets. |

See the [full configuration reference](../content/docs/configuration/environment-variables.mdx) and [image notes](venaryo-runtime-packaging.md). Process and session state are local; do not assume another replica can serve the next segment. On a failed attempt, use an eligible alternate source or the client's existing direct path where available. Opening a direct stream and fetching a playlist are not evidence that a conversion completed.

## Measure playback

Use an owned test clip with known duration, tracks, and codec details. Keep the client/version, source, machine, settings, and network path fixed. Measure direct, remux, and each supported encode mode separately. Record whether the run was cold or warm and how many repetitions were included.

1. Play through the first-party browser. Measure from pressing Play to the first moving frame. Record mode and whether a worker actually started.
2. Check audio/video sync, then seek to a known point. Stop, reopen, and verify that the client resumes at the saved position. Check that a fresh title starts at its beginning.
3. Check whether the worker and temporary output are released on stop, error, and disconnect. Compare CPU, memory, and disk output to direct playback under the same conditions.
4. Report observed startup and seek times with sample counts. Use percentiles only when the sample supports them. Separate failed attempts and unsupported cases from slow successful attempts; redact source URLs and credentials.

Native license, codec, and architecture checks tell you whether a runtime *can* perform a conversion. Only actual playback tests show what a user sees.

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
