# Session gate for the Vynaro media gateway

This example protects the standalone Vynaro sidecar media exposed through
the Venaryo HTTPS origin. The gateway asks Venaryo to verify the browser's
short-lived HttpOnly cookie before proxying a playlist, initialization file,
segment, or direct MP4. The cookie is set using a valid Jellyfin web session;
its authorization revision is checked on media access. Never forward the
cookie or the user's Authorization header to the sidecar.

A new sign-in registers a direct-media session in the application database.
When enabling this gate for the first time, sign in again on devices already
signed in: their older tokens have no direct-media session. Signing out revokes
that login across tabs and replicas, without ending independent logins on other
devices. Profile switching within one login does not create a new session.
After 90 days without renewal, sign in again to use protected media. If a device
is offline when it signs out, server revocation cannot be confirmed; do not
treat local credential removal as proof of server logout.

An application-only update leaves the browser gate off. Existing browser
sessions can keep playing through an unchanged gateway; the update alone
does not protect previously public media URLs. To enable the browser gate,
deploy the matching server and web builds, set
`VENARYO_DIRECT_MEDIA_BROWSER_GATE_ENABLED=true` on every Venaryo instance,
and restart them. Use the configured canonical HTTPS origin. Reauthenticate
older sessions and verify a browser can obtain a grant before importing the
supplied Caddy fragment. Import it inside the existing method-and-path media
handler, before its media reverse proxy. If the fragment is active while the
app opt-in is missing, the gateway denies cookie-based media requests. Do not
disable the flag while relying on that route for browser playback. Keep the
default rejection for unrecognized media paths, the non-public sidecar listener,
and the response's private, no-store cache policy. Do not add a public route that can bypass the gateway. Confirm
the public proxy does not cache these paths. Validate the candidate Caddyfile
and keep the prior deployment configuration available for rollback.

For native players and server-side remux/transcode, see the [private media
compatibility and rollout checks](./venaryo-private-media-clients.md).

Before production use, verify in isolation:

1. An anonymous browser gets 401 for every affected asset type, including HEAD
   and a ranged GET.
2. A signed-in browser can start the real provider stream, fetch child
   playlists and segments, and seek when supported.
3. The same browser gets 401 again after signing out; a separate anonymous
   browser never gains access.
4. Check any native clients or internal workers that fetch a sidecar URL.
   They do not carry the browser cookie and must have a private, authenticated
   route before enabling this gateway for them. Do not exempt the public URL.
