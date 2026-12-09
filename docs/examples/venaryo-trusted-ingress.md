# Preserve HTTPS through a private tunnel and an internal Caddy gateway

The first-party browser processing capability and the managed playback control
routes require a signed-in viewer, the canonical HTTPS origin, a trusted
request protocol and same-origin fetch metadata. A public HTTPS endpoint can
still lose those capabilities if an internal HTTP proxy replaces
`X-Forwarded-Proto: https` with `http`.

Caddy deliberately discards incoming forwarded headers from untrusted peers.
Do not fix this by trusting every private address, forcing
`X-Forwarded-Proto: https` on an ordinary HTTP listener, or relaxing
Venaryo's secure-request, bearer, origin, and fetch-metadata checks.

## Two separate ingress paths

When a tunnel client on the Docker host forwards the original HTTPS request
over HTTP to an internal Caddy container:

1. Keep the ordinary HTTP listener and its existing bind for native clients.
2. Add a dedicated listener, published **only on host loopback**, for the
   verified local tunnel client. The example uses container port 8081.
3. Determine the Docker host's actual source address as seen by that listener.
   Trust only that verified address on the dedicated listener. Do not use a
   whole Docker subnet or the shortcut `private_ranges`. Ensure the ingress
   terminator overwrites untrusted forwarded metadata rather than accepting
   it from public clients. Treat other processes on the Docker host as part
   of the local trusted administration boundary.
4. Preserve the same application routes and media-sidecar authorization on
   both listeners. Configure the trusted proxy on only the tunnel listener.
   For example, with a verified host peer of `172.30.0.1`:

```caddyfile
{
    servers :8081 {
        trusted_proxies static 172.30.0.1/32
        trusted_proxies_strict
    }
}

:8080, :8081 {
    reverse_proxy venaryo:3000
}
```

This is a minimal illustration, not a replacement for a deployment's
existing gateway configuration. Retain its global settings, health checks,
sidecar handlers, access policy, and data mounts.

Publish the existing port as before, and add a separate mapping such as
`127.0.0.1:62261:8081`. Point only the authenticated tunnel's origin
service at that new loopback port. Do not publish port 8081 on a public or
tailnet interface. With a remotely managed tunnel, changing the origin
service requires an authorized change in its management plane. Verify the
Docker peer again if the Compose network is recreated.

## Regression and acceptance

```sh
python3 -B .github/scripts/test-venaryo-forwarded-proto.py
```

The fixture uses real Caddy and an isolated echo backend. It verifies that
the original untrusted HTTP path discards incoming HTTPS metadata, that a
trusted host ingress preserves the original protocol, and that a separate
network peer cannot spoof HTTPS on either listener. The fixture does not
authorize a live tunnel or prove provider playback.

After applying a deployment-specific change:

- Verify the new host mapping is loopback-only and verify the tunnel's
  authenticated origin route and forwarded-header behavior.
- Check the ordinary HTTP/native-client route remains unchanged, including
  its rejection of spoofed HTTPS metadata.
- From the actual public HTTPS web application, authenticate with a test
  profile and verify the negotiated `VenaryoWebHls`,
  `VenaryoDirectRelay`, and `VenaryoAutomaticMediated` capabilities.
- Exercise a known authorized representation that genuinely requires
  processing. Verify the named prepare, exact FFprobe observation,
  selected delivery mode and decoded audio/video. An advertised capability
  alone is not evidence of working transcoding.
- Verify access checks and the three services' health; retain the previous
  tunnel origin and gateway configuration for rollback.

References: [Caddy reverse proxy defaults](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults)
and [trusted proxies](https://caddyserver.com/docs/caddyfile/options#trusted-proxies).
