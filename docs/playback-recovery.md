# Browser playback recovery

Automatic startup recovery and mediated preparation are independent. A fresh,
unnamed **Play** action on a film or episode in the same-origin HTTPS web player
can advance to two ordered alternates when the renderer chain reports a terminal
startup failure. This is not an HTTP health verdict: it does not mark an addon
globally unhealthy, reorder a shared stream list, or change saved preferences.

Automatic mediated preparation remains negotiated and movie-only. If that
capability is unavailable or preparation is declined, the native startup
recovery remains available. Explicitly selected sources, resumed sessions,
playlists, live channels, external players and manually chosen quality do not
acquire the new automatic startup intent. The existing playback and recovery
paths remain in place. A replacement is named, and only an exact, single-use
in-memory handoff may carry the remaining automatic startup budget to that
route. The action may try at most three distinct sources (initial plus two
alternates), with a 90-second deadline for starting new alternate transitions.
The deadline does not forcibly terminate media already opening or playing.
The action cannot revisit a failed ID, restart automatic mediated preparation,
or persist its authorization in a URL. Recovery is subject to the user's
failover setting and is abandoned if the action changes or its deadline expires.

## Reproducing the regression

On a development host with FFmpeg, OpenSSL, Chromium, Playwright and aiohttp,
build the web workspace and run:

```sh
pnpm -F @aiostreams/web build
python -B .github/scripts/test-venaryo-browser-startup.py --ranked-startup
```

The scenario uses synthetic MP4 media on a temporary HTTPS origin and an actual
HTTP 503, 404 or 429 response or a real untrusted TLS handshake from the leading
version, followed by a second version returning HTTP 503. It verifies the playback
report, decoded video frames and AAC bytes from the third version for an episode and a movie, including
when automatic mediated preparation is unavailable, and verifies that a named
version does not silently switch. Each case gets an independent browser context.
The second HTTPS fixture presents a different certificate from the pinned main
test server; Chromium rejects it before sending a media request. Recovery plays
the healthy alternate, not the certificate-invalid source.
Run the script without the option for the existing broader playback regression.

A fixture pass does not establish the availability of any external addon,
authorize access to remote media, or replace acceptance on a deployed instance.

## Alternate HLS audio

The Media Source Extensions (MSE) renderer uses the installed full HLS.js
build, which includes alternate audio rendition controllers. The audio menu
lists the active rendition group and uses group-scoped track identifiers rather
than an ordinal shared across unrelated groups. The ordinary native HLS path
remains unchanged: native browsers may support HLS playback without exposing
the AudioTrackList API. The player does not force MSE for every native-capable
browser or remote origin.

This change does not enable protected-media playback, interstitial processing,
content steering, CMCD reporting or HLS subtitle controllers. Existing subtitle
and external-player policies continue to apply.

```sh
python -B .github/scripts/test-venaryo-browser-startup.py --alternate-audio
```

The fixture generates independent H.264 video and two AAC audio renditions
(440 Hz and 880 Hz). It overrides only the browser's native HLS capability
advertisement to exercise MSE on browsers that would otherwise select native
HLS. Real HTTPS manifests, segments, video frames, AAC decoding and the audio
menu are used. A Web Audio analyser verifies that the media element actually
outputs the second tone after selection. This is not a test of a physical
speaker or of every remote provider.

Do not infer that a silent remote MP4 contains no audio based only on a
Chromium decoded-byte counter. Codec and track facts require bounded,
authorized inspection of the actual representation. A positive decoded-byte
count alone does not establish audible content or the intended language.

## Browser playback evidence

Open **Statistics → Playback** in the browser player to inspect the actual
renderer, decoded resolution, dropped/total frames, audio decoding evidence,
decoded audio bytes (when exposed), renderer-visible audio track count and
volume/mute state. The browser does not inspect arbitrary provider URLs for
this view or transmit the data to another server. Direct and relayed
representations can both use the native renderer; the renderer label is not
a claim about server delivery mode.

Audio byte counts are optional browser-specific counters. Zero means no
decoded audio data was observed, not that the file has no audio track. A
positive count can include encoded silence. An unavailable counter is not
a failed decode. A generic track inferred from an addon filename is not an
observed media track. The view does not initiate recovery, change volume,
or penalize providers from these observations.

```sh
python -B .github/scripts/test-venaryo-browser-startup.py --audio-evidence
```

This local fixture uses identical advertised audio metadata with three actual
media representations: video-only, AAC carrying silence, and AAC carrying a
tone. It verifies the rendered statistics, mute preservation and counter reset
on an actual source switch.

For provider failures, keep certificate validation, mixed-content rules,
authentication and access checks intact. Browser navigation to an address is
not equivalent to embedded playback; security warnings and failed credentials
must remain distinct from missing media, unsupported codecs and absent audio.
Never retain provider credentials or signed playback URLs in diagnostic logs.

## Transport failures

The resolved public HTTP lane accepts authorized native addon sources without
a per-provider origin grant, subject to the existing public-address, port,
header and redirect checks. HTTP-to-HTTPS upgrades retain the destination's
own locator and strip source headers across origin boundaries. An HTTPS page
cannot authorize a browser certificate exception for an embedded media element.

The backend distinguishes known certificate verification failures using
finite Node.js/OpenSSL error-code categories:

- `tls-untrusted`: untrusted issuer or incomplete trust chain.
- `tls-expired`: certificate validity interval failure (expired or not yet valid).
- `tls-identity`: certificate identity mismatch.
- `tls-invalid`: other recognized certificate validation failures.

These are inconclusive health observations, not a provider-wide availability
verdict, and are not negatively cached by the health engine. Named preparation
logs the corresponding `mediated-http-tls-*` reason without peer addresses,
certificate details, URLs or credentials. Unrecognized network errors remain
generic transport errors. By default the reader requires successful TLS validation; classification alone
is not permission to send credentials to an unauthenticated peer or retry over
plaintext.

The transport test suite includes a real self-signed HTTPS fixture, verifies
that no HTTP request reaches it, and exercises the existing no-grant public
HTTP-to-HTTPS redirect lane with an isolated wire adapter. An actual remote
provider may still require a corrected certificate or a trusted alternate
source. These tests do not establish remote provider availability.

### Global public-media compatibility

Set `VENARYO_MEDIA_TLS_COMPATIBILITY=true` as an operator environment
setting (restart required). No per-domain list is needed. Each HTTPS request
tries normal verification first; only recognized untrusted-chain, validity
interval or hostname errors permit one compatibility retry in an isolated
public-media pool. Revocation and other invalid-certificate errors do not
trigger this fallback. Explicit CA grants retain their strict policy.
Reusable Authorization, Cookie and X-API-Key headers require verified TLS.
HTTP remains supported under the existing public-source policy. No HTTPS
to HTTP downgrade is introduced.

The fallback does **not** authenticate the remote peer. An active network
attacker can read signed URLs and other request metadata or alter media.
The operator must accept this risk; the setting is disabled by default.
The public address checks, redirect restrictions, source authorization,
timeouts, byte budgets and authenticated browser delivery remain unchanged.
No global Node TLS environment variable is changed. A rate-limited warning
reports the finite certificate error category without a URL or credential.
Synthetic HTTPS fixtures verify all three retry categories, but cannot
guarantee arbitrary providers or unsupported media formats.

### Origin-specific certificate trust

An operator may add a single independently verified PEM certificate to an
existing exact HTTPS origin grant using the optional `tlsCa` property.
This is available only for `public-direct` grants on the standard HTTPS
port, scoped to the matching principal and origin. The normal system CA
store remains available. Certificate-chain, validity and hostname checks
remain enabled; private addresses, other profiles, other origins and
plaintext fallback are not authorized by this option. Redirects independently
resolve their destination trust policy. An expired or wrong-host certificate is not repaired by adding a CA. The
separate compatibility option above intentionally trades peer authentication
for playback availability on eligible public media.

## Running video without decoded audio

The built-in browser may request an exact-source audio-only repair after six
seconds of sustained video progress with a supported decoded-audio counter
remaining at zero. This counter does not measure audibility. Missing counters,
muted output, paused/seeking playback, background playback, changed track
selection and uncertain timelines are not evidence of an audio incompatibility.
The authenticated server must independently confirm exactly one audio track
and a supported audio-only conversion plan. Additional embedded tracks are
not discarded. The original continues during preparation; declined or
cancelled preparation leaves it intact. The handoff retains the latest
reported position and copies the video without re-encoding it. Failed
startup of the repair restores the original once. The optional capability
is negotiated before requesting the repair.

Named preparation also distinguishes source-size limits, probe-input limits
and probe timeouts from generic failures. The default operator input and cumulative output
budgets are now 8 GiB and 6 GiB, respectively, with the existing one-worker
default and 24 MiB metadata-probe ceiling. Range-capable sources are read on
demand. Sequential origins still require a bounded anonymous spool and must
fit on the temporary filesystem. Output admission and ongoing writes check
filesystem headroom and preserve a 1 GiB reserve. These checks cannot
guarantee free space against simultaneous unrelated disk writers. EVENT
packages retain their segments for seek; they are not unbounded sliding
windows. Large-file admission is not a promise of full playback within the
output, duration and processing deadlines.

The `--audio-repair` browser fixture models decoder loss using video-only
MP4, and exercises real AAC/H.264 HLS generated from the same synthetic
picture and an E-AC3 input. Its control API is simulated. It separately
checks healthy AAC and a declined repair on genuinely video-only media.
It is not a live provider or browser E-AC3 codec acceptance test.

## Resuming a previously playable episode

A stored version identity is not proof that its current locator remains valid.
The named startup retry performs one fresh, scoped PlaybackInfo request and,
when the provider can confirm the same representation, accepts a renewed
descriptor without changing the selected source or requested seek position.
It does not refresh every addon or bypass provider authorization.

Run the named retry regression:

```sh
python -B .github/scripts/test-venaryo-browser-startup.py --named-retry
```

The regression includes a previously playable episode whose local synthetic
locator returns HTTP 403 on the next playback session. It verifies a new
descriptor, unchanged source ID, and a playing report at the original resume
position. Expiry is simulated between actual browser sessions, not by waiting
hours. Persistent failures remain bounded. Real provider renewal still depends
on the provider supplying enough evidence to identify the same representation.
