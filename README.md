# Venaryo

[![Venaryo CI](https://github.com/isyuricunha/AIOStreams/actions/workflows/venaryo-ci.yml/badge.svg?branch=Venaryo)](https://github.com/isyuricunha/AIOStreams/actions/workflows/venaryo-ci.yml?query=branch%3AVenaryo)

Venaryo is a self-hosted media server and web player. Connect the catalogs and sources you use, choose how to filter and rank their results, then watch in the browser or connect a compatible client. Venaryo does not include a media library, a provider subscription, or a public streaming service.

Venaryo started from [AIOStreams](https://github.com/Viren070/AIOStreams). This repository maintains the application, web player, playback policies, CI, and releases independently. It still uses the [AIOStreams engine](https://github.com/AIOStreams/engine) for torrent and Usenet operations. That engine is not the video transcoder. The repository URL and some compatibility identifiers still say AIOStreams; the project and its releases are called **Venaryo**. See [which names stay compatible and why](docs/project-identity.md).

## Run it locally

Use a Linux amd64 or arm64 Docker host with the Compose plugin, Git, OpenSSL, and Node.js 24. Node.js generates build metadata from the Git checkout; this step does not need npm packages or production configuration. These instructions build this checkout; they do not require an already published image.

```sh
git clone --branch Venaryo --single-branch https://github.com/isyuricunha/AIOStreams.git venaryo
cd venaryo
# New installation only. Keep an existing .env and its encryption key.
(umask 077; cp -n .env.sample .env)
openssl rand -hex 32
```

In `.env`, set `SECRET_KEY` to the generated 64-character hex value and `BASE_URL=http://localhost:3000`. Keep the default `DATABASE_URI=sqlite://./data/db.sqlite` for a single-container install. Save the key privately: changing it makes existing encrypted configurations unreadable.

```sh
node scripts/generateMetadata.cjs &&
docker build --target venaryo-local -t venaryo:local . &&
docker compose up -d --no-build --pull never --wait &&
curl --fail --silent --show-error http://localhost:3000/api/v1/status > /dev/null
```

Generate the metadata again before building a different revision. An untagged checkout identifies itself as `unreleased` and records its commit.

1. Open <http://localhost:3000/stremio/configure>. Add a catalog and a source you are allowed to use. Set filters and source order, then save your configuration with a password.
2. Use **Save & Install** to open the player or copy the connection details for Stremio or a compatible Jellyfin client. Keep configuration links and provider credentials private.
3. Pick a title and play it. Seek forward, stop, and reopen it to check progress on your client. A healthy container confirms the server is up, not that a particular source plays.

The example binds to **127.0.0.1**. On a remote host, localhost on your laptop is not the server: configure an authenticated or otherwise appropriately restricted HTTPS reverse proxy and set `BASE_URL` to the client-facing address. Do not expose the database or open a wildcard port just to enable remote playback. [Deployment and recovery](packages/docs/content/docs/getting-started/deployment.mdx) explains port overrides, persistent data, and rollback.

## What happens when you press Play?

The server resolves streams from your configured sources. Your ranking determines their order. By default the selected client plays the original stream; the server does not start FFmpeg just because you browse a catalog. A URL can work in one client and not another: codecs, source restrictions, and browser HTTPS rules all matter.

| Delivery | What changes | When it applies |
| --- | --- | --- |
| Direct Play | No server-side audio or video conversion | The client can play the source. This is the normal path, including for sources that cannot be mediated. |
| Remux | Copies eligible tracks into MPEG-TS HLS segments | Optional first-party web fallback for an authorized progressive source with compatible H.264 video and, if present, compatible AAC audio. |
| Software transcode | Re-encodes only the enabled, incompatible track or tracks | Opt-in cases: mono/stereo AC-3 or E-AC-3 to AAC, eligible SDR MPEG-2 video to H.264, or both. It is not an arbitrary-codec converter. |

HLS describes delivery, not whether any track was encoded. Worker-based playback is off by default. It requires same-origin HTTPS, an authenticated web viewer, an explicit source-origin grant, and a compatible runtime. Automatic preparation is separately opt-in; it does not silently reorder the list or replace your manual selection. See [playback decisions, limits, and failure behavior](packages/docs/architecture/venaryo-playback.md) before enabling it. Stremio integration and Jellyfin API compatibility do not mean every third-party client can request the worker.

### Source health and failover

A catalog lists titles. Addons return possible streams. The resolver applies your filters and preserves the resulting order. Source probes distinguish an unreadable source from one whose codecs are still unknown. The selection library can probe a bounded set in parallel; the optional automatic first-Play flow currently checks **only the leading movie source**, not the entire list. On an eligible failure the browser can try another source. It does not promise automatic recovery from every failure or silently override an explicit source choice.

### Hardware

The container targets **Linux amd64 and arm64**. You do not need a GPU for Direct Play or remux. Neither architecture alone guarantees enough CPU for real-time software encoding. Size a host against the codecs, resolution, concurrency, and network throughput you actually use. Provide writable disk space for the database, configured caches, and any temporary media output. Start with the default limit of one worker. A native build or an engine compatibility check does not certify GPU support, every older CPU, or playback throughput on a particular device.

## Configure your instance

- **Bootstrap:** [.env.sample](.env.sample) covers the listening address, database, encryption key, operator authentication, and playback controls. Protect `.env`; never send it with a bug report.
- **Runtime:** use the dashboard for source behavior, branding, filters, and rate limits. An environment override pins its value and makes that field read-only in the dashboard. Profiles, provider configuration, and watch state are not part of the source image; back up your own persistent data.
- **Native tools:** FFprobe identifies tracks. FFmpeg creates eligible HLS output. The separate upstream engine handles torrents and Usenet. [Runtime packaging](packages/docs/architecture/venaryo-runtime-packaging.md) explains what is included in each target.
- **Clients:** the first-party web player uses the server's Jellyfin-compatible API. Stremio consumes the addon manifest. Some packages and old mobile/TV downloads in the source tree are inherited clients, not releases of Venaryo. Start with the web player when checking server behavior.

## Develop and verify a change

Use Node.js 24 and the pnpm version pinned in [package.json](package.json). With Corepack available, run the following from the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run build
pnpm -F core test
pnpm -F server test
pnpm -F web test:venaryo
```

Use `pnpm dev` for the server, core, configuration frontend, and player in watch mode. The [developer guide](packages/docs/content/docs/guides/development.mdx) explains how to connect a frontend dev server. [Core](packages/core/src/playback) owns planning and bounded probes; [server routes](packages/server/src/routes/jellyfin) authenticate requests and deliver streams; the [web player](packages/web/src/lib/playback) negotiates playback with the browser.

Before reporting a playback regression, try the same source and client with direct playback and with the relevant opt-in enabled. Record the selected mode, time to first moving frame, whether seeking/resume worked, and whether the worker stopped. A status response, a stream probe, or the first playlist alone is not a playback test. For repeatable measurements, see the [benchmark procedure](packages/docs/architecture/venaryo-playback.md#measure-playback).

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| The player opens but the library is empty | Add a catalog **and** a compatible metadata source to the active profile. A stream provider alone need not supply either. |
| One result fails but another plays | Try both in the same client. Compare source restrictions and track compatibility. Do not assume that installing FFmpeg makes every result eligible for fallback. |
| Something plays locally but not through HTTPS | Check the client-facing `BASE_URL`, proxy host/scheme, and the browser's mixed-content error. Do not downgrade the public site or disable TLS checks. |
| An HLS URL is returned but playback stalls | Confirm the first segment loads, the browser decodes frames, the chosen mode is allowed, and the instance has enough worker budget and disk. Do not share full source or session URLs. |
| Profiles fail to open after moving the server | Verify the volume/database, restore the matching encryption key, and test one existing profile in isolation before allowing writes. |

## Releases and maintenance

Use [Venaryo releases](https://github.com/isyuricunha/AIOStreams/releases) and the [Venaryo changelog](CHANGELOG.md), not an upstream tag or an upstream container named `latest`. An application release, a published image, and an operator's deployment are separate events. Build from source until the intended release lists its artifacts. The [release runbook](docs/releasing.md) describes versioning and publication; nothing in the quick start updates a live deployment automatically.

Upstream engine changes are evaluated as dependency updates, not merged wholesale into the application. The pin records the upstream tag, commit, and Linux artifact checksums. A proposed change goes through native builds and compatibility tests; checking for a newer engine does not change a running instance. The original project is a reference for fixes and security updates, not an automatic source of application merges.

### Roadmap

The next useful work is to expand playback fixtures, compare startup and seek behavior on both supported architectures, and close gaps with real clients one at a time. Keep coverage for Direct Play and saved progress as each fallback is added. A new client or codec path needs a working fixture, an integrated client test, and clear limits before it is listed as supported. Hardware transcoding, broad codec support, and parity with every native client are **not** promises of this release.

For a bug, [open an issue in this repository](https://github.com/isyuricunha/AIOStreams/issues) with the commit or image digest, architecture, browser/client, and steps to reproduce. Describe the symptom and expected result. Do not include private source URLs, profiles, credentials, playback tokens, or unsanitized logs.

## Credits and license

Venaryo is derived from AIOStreams by Viren070 and its contributors. The application's [GNU Affero General Public License v3.0 only](LICENSE) remains in effect. Third-party software retains its own authorship, notices, and licenses, including the separately maintained engine. Only use sources you have permission to access and follow your providers' terms.

The inherited application also benefits from:

- [mpv](https://mpv.io), [FFmpeg](https://ffmpeg.org), [libass](https://github.com/libass/libass) and
  [Media3 ExoPlayer](https://github.com/androidx/media), which the apps play video with, and
  [WebGPU-Player](https://github.com/alchemyyy/WebGPU-Player) and [JASSUB](https://github.com/ThaUnknown/jassub),
  which play video and draw subtitles in a browser.
- [Jellyfin](https://jellyfin.org), whose API the media server speaks.
- [mhdzumair/mediaflow-proxy](https://github.com/mhdzumair/mediaflow-proxy) and [MunifTanjim/stremthru](https://github.com/MunifTanjim/stremthru).
- UI components and issue templates adapted with permission from [5rahim/seanime](https://github.com/5rahim/seanime).
- [NzbDAV](https://github.com/nzbdav-dev/nzbdav) and [AltMount](https://github.com/javi11/altmount) support, inspired by
  [Sanket9225/UsenetStreamer](https://github.com/Sanket9225/UsenetStreamer/).
- [sleeyax/stremio-easynews-addon](https://github.com/sleeyax/stremio-easynews-addon), the project's initial structure.
- The formatter, inspired by and adapted from [diced/zipline](https://github.com/diced/zipline).
- The Stream Expression Language, powered by [silentmatt/expr-eval](https://github.com/silentmatt/expr-eval), via the patched
  [jorenbroekema/expr-eval](https://github.com/jorenbroekema/expr-eval) fork.
