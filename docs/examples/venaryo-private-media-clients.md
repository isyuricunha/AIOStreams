# Private media: native clients and server processing

The public media URL is an identifier, not proof of sign-in. Protect the entire
sidecar namespace, including master and child playlists, initialization files,
segments, MP4, HEAD and Range. Never bypass the gate for a player user agent,
Referer, a private-looking IP, or a particular type of media. Keep the sidecar
unpublished and turn off shared caching for both positive and negative responses.

## Native clients

Enable `VENARYO_PRIVATE_MEDIA_HEADERS=true` **only** with the matching gateway,
server and session schema. Use the configured canonical HTTPS origin. Caddy must
authenticate every media request and strip _all_ Jellyfin credential headers and
cookies before forwarding to the sidecar; the example fragment performs both
steps. Native apps that already restrict their Jellyfin auth header to their own
HTTPS server can authenticate this way for both direct MP4 and HLS. They must
send the header on the playlist and **every** same-origin child request. They
must not forward it through redirects to other origins or to external subtitle
providers. Reauthenticate sessions created before the session registry.

**Do not treat URL-only clients as supported by this configuration.** The bundled
Android and desktop mpv hosts pass arbitrary `RequiredHttpHeaders` using
`http-header-fields`, which does not itself restrict them to the media origin.
The server deliberately does not send the user's token down this path. If a
required player relies on a copied URL, does not share the browser cookie, or
cannot isolate credentials by destination, keep rollout blocked for that
player until it gains a verified scoped transport. Do not add a credential to
the URL. The same-origin browser path uses its own revocable cookie and independent
`VENARYO_DIRECT_MEDIA_BROWSER_GATE_ENABLED` setting.

## Server-side reader

To authorize an eligible progressive file for remux or transcode, also enable
the existing HTTP processing feature and add an **explicit** player origin grant
for the intended principal, with `credentialScope: "private-sidecar"` and
`origin` equal to the canonical HTTPS origin. An existing `public-direct`
grant does **not** grant credentialed access. A private-only grant is enough
for the first-party web player to discover processing; automatic preparation
additionally requires its own opt-in. Input must already have been resolved for
that signed-in viewer. Only an exact sidecar MP4 is eligible.
The reader authenticates in a header limited to the file, session, profile and
authorization revision, never forwards the Jellyfin token, rejects redirects,
and keeps the usual TLS, approved-origin, address and range constraints. No
new public endpoint, sidecar listener or generic service password is needed.

Authentication does not make an input processable. The progressive reader
requires repeatable ranged reads and a strong, stable ETag; it explicitly does
not consume HLS playlists. Do not synthesize an ETag from file size or remove
the checks. The standalone Vynaro sidecar examined during integration did not
emit a strong ETag for its direct MP4 response. That version can serve direct
play but cannot supply a verified progressive input for FFmpeg. HLS from the
sidecar is played directly rather than remuxed again.

## Before rollout

- Check each configuration used by the affected profiles in **Configure →
  Advanced → Parent config**. A **Parent Config** card with an **Unlink**
  button means it is linked; **Link a Parent Config** means it is not. Record
  only linked/unlinked status or counts, never configuration IDs, credentials,
  exports, or screenshots of the card.
- Do not roll out the gate to a deployment that must serve linked
  configurations. The authorization check rejects inherited settings until it
  can validate the child and parent revisions together. Signing in again
  cannot make a linked configuration eligible. Leave inheritance and the
  authentication checks intact.
- Validate the complete candidate Caddy configuration, not only this snippet.
- Using a disposable profile, play in each required browser/native client,
  seek, change sources and play a child segment. Confirm the sidecar does not
  receive Jellyfin/media credentials and another origin never receives them.
- After signing out, repeat a ranged request and child request with the old
  session. Neither the copied URL nor stale credentials should return media.
- Where processing is required, check a genuine eligible source end to end.
  A player opening the master or a successful anonymous denial is not proof
  that a native player or FFmpeg job completed.

An isolated smoke test is included. With the repository dependencies installed,
core built, and Caddy, OpenSSL and FFmpeg available, run
`node --import tsx test/private-media-gateway.mjs` in `packages/server`. It
uses only loopback, a temporary trusted test certificate, a fresh SQLite
account and generated footage. Run it again with `app-only` and with
`gate-without-app-opt-in` as the final argument to check staged rollout:
the former preserves ungated playback during a matching app upgrade; the
latter must deny playback at the gateway. Passing is not certification of any
third-party player or external provider.
