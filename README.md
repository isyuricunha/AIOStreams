# Venaryo

<p align="center">
  <img src="branding/venaryo-readme.svg" width="920" alt="Venaryo cover art: four media tracks converge on a play symbol">
</p>

<p align="center">
  <strong>A self-hosted media server and web player for your catalogs and stream sources.</strong><br>
  Connect your addons, choose which results come first, and watch in the browser or a compatible client.
</p>

<p align="center">
  <a href="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-ci.yml?query=branch%3AVenaryo"><img src="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-ci.yml/badge.svg?branch=Venaryo" alt="Venaryo CI"></a>
  <a href="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-container-check.yml?query=branch%3AVenaryo"><img src="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-container-check.yml/badge.svg?branch=Venaryo" alt="Native container checks"></a>
  <a href="LICENSE">AGPL-3.0-only</a>
</p>

<p align="center">
  <a href="https://isyuricunha.github.io/Venaryo/"><strong>Try the demo</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#playback">Playback</a> ·
  <a href="#configuration-and-operations">Operations</a> ·
  <a href="#releases-and-containers">Releases</a> ·
  <a href="#development">Development</a>
</p>

## From browsing to playback

|              | What you control                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Discover** | Connect your own catalogs and metadata sources, then browse from the web player.                                                        |
| **Choose**   | Combine results from your stream addons, filter them, and decide which sources rank first. Manual selection stays in your hands.        |
| **Watch**    | Start in Venaryo's browser player. You can also install its addon in Stremio or connect a compatible Jellyfin client.                   |
| **Host**     | Keep configuration, profiles, and watch state in your own persistent storage. Use SQLite for a single instance or configure PostgreSQL. |

Venaryo does not bundle a media library, a provider subscription, or a public streaming service. Bring sources you have permission to use.

## Quick start

Build from source on a **Linux amd64 or arm64** Docker host. You need Docker with the Compose plugin, Git, OpenSSL, and Node.js 24. No published image or pnpm dependency install is required on the host.

**1. Clone and configure**

```sh
git clone --branch Venaryo --single-branch https://github.com/isyuricunha/Venaryo.git venaryo
cd venaryo
# New installations only. Leave an existing .env and encryption key untouched.
(umask 077; cp -n .env.sample .env)
openssl rand -hex 32
```

In `.env`, set `BASE_URL=http://localhost:3000` and paste the generated value into `SECRET_KEY`. Leave `DATABASE_URI=sqlite://./data/db.sqlite` for a single-container install. Back up the encryption key privately: changing it makes existing encrypted configurations unreadable.

**2. Build and start**

```sh
node scripts/generateMetadata.cjs &&
docker build --target venaryo-local -t venaryo:local . &&
docker compose up -d --no-build --pull never --wait
```

Generate metadata again when you build a different revision. An untagged checkout reports `unreleased` and records its commit.

**3. Connect a source and play**

Open [localhost:3000/stremio/configure](http://localhost:3000/stremio/configure). Add a catalog, a compatible metadata source, and a stream addon. Save with a password, then use **Save & Install** to open the player or retrieve client connection details. Keep configuration links private. Try a title, seek, then reopen it to check that your client resumes.

> [!NOTE]
> Compose binds to `127.0.0.1` by default. For remote access, use a trusted HTTPS reverse proxy with an appropriate access policy and set `BASE_URL` to the exact address your clients use. See [deployment and recovery](packages/docs/content/docs/getting-started/deployment.mdx) before exposing the service or moving its data.

## Playback

Direct Play is the default. The client plays the original source when it can; browsing a catalog does not start FFmpeg.

| Mode                   | What happens                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Direct Play**        | The selected client reads the original stream. No server-side audio or video conversion.                                                                                                  |
| **Remux**              | The web fallback copies eligible H.264 video and, if present, compatible AAC audio into MPEG-TS segments delivered over HLS. Remuxing does not re-encode either track.                    |
| **Software transcode** | Native modes convert eligible mono or stereo AC-3/E-AC-3 to AAC, eligible SDR MPEG-2 video to H.264, or both. These modes are not general-purpose transcoding or hardware acceleration. |

The managed fallback requires an authenticated first-party web session on the configured HTTPS origin and an eligible progressive source. The Docker quick start includes FFmpeg and FFprobe. Workers start only for a verified playback plan. External Jellyfin and Stremio clients are not guaranteed to use this fallback.

Native remux and software conversion are enabled by default for eligible public HTTP(S) addon sources, without per-addon origin configuration. Automatic first-Play preparation considers the leading movie source, with a five-second client request budget before normal playback resumes. It does not scan the entire list, change your ranking, or override manual selection. [Read the exact playback rules and limits](packages/docs/architecture/venaryo-playback.md).

## Configuration and operations

| Need                                                         | Start here                                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Set the URL, database, encryption key, and operator auth** | [.env.sample](.env.sample) and the [environment reference](packages/docs/content/docs/configuration/environment-variables.mdx).                                                                                                           |
| **Change source behavior, filters, or branding**             | Use the dashboard. Environment overrides pin a setting and make it read-only there.                                                                                                                                                       |
| **Upgrade, move, or roll back**                              | [Deployment and recovery](packages/docs/content/docs/getting-started/deployment.mdx). Preserve both the database and its matching encryption key; test a restore before allowing writes.                                                  |
| **Check hardware and dependencies**                          | [Runtime packaging](packages/docs/architecture/venaryo-runtime-packaging.md) distinguishes native binaries, FFmpeg, and the upstream engine.                                                                                              |
| **Investigate a playback failure**                           | [Playback verification](packages/docs/architecture/venaryo-playback.md#measure-playback). Record the client, source behavior, mode, seek/resume result, and first moving frame. A response or playlist alone does not establish playback. |

A catalog without compatible metadata can leave the library empty. A stream that works in one client can still fail in another because of codecs, provider restrictions, or browser mixed-content rules. Check the actual client path before changing security settings. Include the commit or image digest and sanitized reproduction details when you [open an issue](https://github.com/isyuricunha/Venaryo/issues). Do not post source URLs, profile links, or credentials.

## Releases and containers

[Releases](https://github.com/isyuricunha/Venaryo/releases) lists Venaryo's published versions and release notes. See the [changelog](CHANGELOG.md) for changes and the [release runbook](docs/releasing.md) for how they are published. Venaryo uses tags of the form `venaryo-vX.Y.Z`. Its container destination is `ghcr.io/isyuricunha/venaryo`. Build from source if the image for your version has not been published. To pin an image, use the multi-architecture digest from the successful publish job’s [Actions summary](https://github.com/isyuricunha/Venaryo/actions/workflows/release.yml) or the matching version in [GitHub Packages](https://github.com/users/isyuricunha/packages/container/package/venaryo), rather than an unverified `latest`.

Venaryo checks the application and container builds on native Linux **amd64** and **arm64**. Release automation checks the exact commit and then uses Semantic Release and GHCR. Publishing a release or an image does not start, upgrade, or deploy your installation. Passing CI does not guarantee how every source, device, or codec behaves in actual playback.

## Development

Use Node.js 24 and the pnpm version pinned in [package.json](package.json).

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run build
pnpm -F core test
pnpm -F server test
pnpm -F frontend test
pnpm -F web test:venaryo
```

See the [developer guide](packages/docs/content/docs/guides/development.mdx). [Core](packages/core/src/playback) owns planning and bounded probes, the [server routes](packages/server/src/routes/jellyfin) authenticate and deliver streams, and the [web player](packages/web/src/lib/playback) negotiates with the browser.

## Upstream and license

Venaryo is derived from [AIOStreams](https://github.com/Viren070/AIOStreams) by Viren070 and its contributors. Venaryo maintains its own application, player, and releases, and keeps the upstream [AIOStreams engine](https://github.com/AIOStreams/engine) as a pinned dependency for torrent and Usenet operations. The engine is not the video transcoder. Existing package names and technical identifiers are retained where changing them would break compatibility. See [project identity and compatibility](docs/project-identity.md).

The application is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Third-party components retain their own licenses and notices.

<details>
<summary>Additional upstream credits</summary>

- [mpv](https://mpv.io), [FFmpeg](https://ffmpeg.org), [libass](https://github.com/libass/libass), [Media3 ExoPlayer](https://github.com/androidx/media), [WebGPU-Player](https://github.com/alchemyyy/WebGPU-Player), and [JASSUB](https://github.com/ThaUnknown/jassub) provide playback and subtitle components.
- [Jellyfin](https://jellyfin.org) provides the API model used by compatible clients.
- [mediaflow-proxy](https://github.com/mhdzumair/mediaflow-proxy) and [stremthru](https://github.com/MunifTanjim/stremthru) inform upstream integrations.
- UI components and issue templates were adapted with permission from [Seanime](https://github.com/5rahim/seanime).
- [NzbDAV](https://github.com/nzbdav-dev/nzbdav) and [AltMount](https://github.com/javi11/altmount) support was inspired by [UsenetStreamer](https://github.com/Sanket9225/UsenetStreamer).
- The original structure was based on [stremio-easynews-addon](https://github.com/sleeyax/stremio-easynews-addon); the formatter was adapted from [Zipline](https://github.com/diced/zipline).
- The Stream Expression Language uses [expr-eval](https://github.com/silentmatt/expr-eval) through the patched [expr-eval fork](https://github.com/jorenbroekema/expr-eval).

</details>
