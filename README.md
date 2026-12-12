# Venaryo

<p align="center">
  <img src="branding/venaryo-readme.svg" width="920" alt="Venaryo cover art: four media tracks converge on a play symbol">
</p>

<p align="center">
  <strong>A self-hosted media server and web player for your catalogs and stream sources.</strong><br>
  Connect your addons, explore catalogs, keep track of what you watch, and play in the browser or a compatible client.
</p>

<p align="center">
  <a href="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-ci.yml?query=branch%3AVenaryo"><img src="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-ci.yml/badge.svg?branch=Venaryo" alt="Venaryo CI"></a>
  <a href="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-container-check.yml?query=branch%3AVenaryo"><img src="https://github.com/isyuricunha/Venaryo/actions/workflows/venaryo-container-check.yml/badge.svg?branch=Venaryo" alt="Native container checks"></a>
  <a href="LICENSE">AGPL-3.0-only</a>
</p>

<p align="center">
  <a href="https://isyuricunha.github.io/Venaryo/"><strong>Try the demo</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#faster-browsing-and-caching">Caching</a> ·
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

Run Venaryo on Linux **amd64 or arm64** with Docker Compose and OpenSSL. No Git clone, Node.js, or build is needed.

**1. Save this as `compose.yaml`** (also available as [compose.quickstart.yaml](compose.quickstart.yaml)).

```yaml
services:
  venaryo:
    image: ghcr.io/isyuricunha/venaryo:latest
    # Pin a published version for reproducible upgrades, e.g. :v1.10.1.
    restart: unless-stopped
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      BASE_URL: "${BASE_URL:-http://localhost:3000}"
      SECRET_KEY: "${SECRET_KEY:?Generate SECRET_KEY in .env first}"
      DATABASE_URI: "sqlite://./data/db.sqlite"
      # Optional: external PostgreSQL instead of SQLite (replace DATABASE_URI).
      # DATABASE_URI: "postgres://user:password@db:5432/venaryo"
      # Optional: authenticated Redis on a reachable private network.
      # REDIS_URI: "${REDIS_URI:?Set an authenticated Redis URI in .env}"
      # Optional: longer cache lifetimes (seconds) and entry limits.
      # CATALOG_CACHE_TTL: "1800"
      # ADDON_CATALOG_CACHE_TTL: "1800"
      # META_CACHE_TTL: "86400"
      # CATALOG_CACHE_MAX_SIZE: "10000"
      # META_CACHE_MAX_SIZE: "50000"
      # Optional: pre-warm an existing configuration (set its alias).
      # VENARYO_CACHE_WARM_ENABLED: "true"
      # VENARYO_CACHE_WARM_ALIASES: "your-config-alias"
    volumes:
      - ./data:/app/data
```

**2. Generate the encryption key and start**

Run these commands in the directory containing your Compose file:

```sh
# New installations only. Never replace an existing encryption key.
if [ ! -e .env ]; then
  (umask 077; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
fi
docker compose up -d --wait
```

Open [localhost:3000/stremio/configure](http://localhost:3000/stremio/configure). Add your catalogs, a compatible metadata source, and stream addons. Save your configuration with a password, then use **Save & Install** to open the player or retrieve your client connection details.

> [!NOTE]
> The example is local-only by default. For remote access, configure a trusted HTTPS reverse proxy and set `BASE_URL` in `.env` to your exact public HTTPS address. Managed web playback fallback requires HTTPS. Keep configuration links, your encryption key, and backups private. See [deployment and recovery](packages/docs/content/docs/getting-started/deployment.mdx).

For upgrades, make a consistent backup of `./data` and `.env` together (stop the service first for a simple SQLite file backup), review the release notes, then run `docker compose pull && docker compose up -d --wait`. Pin a published version or digest when you need a reproducible rollback.

<details>
<summary>Build from source instead</summary>

The repository's existing `compose.yaml` remains the source-build workflow. Install Git, OpenSSL, Node.js 24 and Docker Compose, then:

```sh
git clone --branch Venaryo --single-branch https://github.com/isyuricunha/Venaryo.git venaryo
cd venaryo
(umask 077; cp -n .env.sample .env)
openssl rand -hex 32
```

Set `BASE_URL=http://localhost:3000` and `SECRET_KEY` in `.env`, preserving any existing encryption key. Leave `DATABASE_URI=sqlite://./data/db.sqlite` for a single-container install.

```sh
node scripts/generateMetadata.cjs &&
docker build --target venaryo-local -t venaryo:local . &&
docker compose up -d --no-build --pull never --wait
```

Generate metadata again when building a different revision. An untagged checkout reports `unreleased` and records its commit.

</details>

## Faster browsing and caching

Venaryo keeps frequently used catalog and title information ready to reuse, so returning to a shelf or title can require fewer requests to addons.

- **Catalog and metadata caching:** choose how long browsing data stays fresh and how many entries are retained. The optional example uses 30 minutes for catalogs and 24 hours for title metadata; these are suggested settings, not factory defaults. Give time-sensitive release catalogs shorter lifetimes through the dashboard.
- **Proactive cache warming:** optionally refresh first catalog pages and selected title metadata before expiry, prioritizing relevant titles such as favorites and shows in progress. It runs with bounded request budgets, for explicitly selected configuration aliases, and does not fetch streams or download media.
- **Optional Redis:** use an authenticated private Redis instance for shared caching. A single container also works without Redis. Your database and encryption key remain essential even when Redis is enabled.

Enable warming after saving a configuration by uncommenting the two warming options and replacing the example alias with its real alias. Recreate the container with `docker compose up -d --wait` after changing environment settings. Environment overrides take precedence over dashboard settings.

Cache warming helps repeated browsing, but a new search or a slow upstream addon may still take time. [All cache and warming options](packages/docs/content/docs/configuration/environment-variables.mdx).

## Playback

Venaryo tries to play the original stream first. When the browser cannot play an eligible source, it can try a server-assisted fallback instead:

- **Direct Play:** watch the original video without conversion.
- **Remux:** change the delivery format without re-encoding compatible audio or video.
- **Software conversion:** convert eligible incompatible audio or video when necessary.

The published Venaryo image includes FFmpeg and FFprobe. Server-assisted playback is available to authenticated users on the configured HTTPS web origin, within the supported formats and resource limits. Other clients may have different capabilities. Automatic preparation considers the leading movie source without changing your ranking or manual selection.

For supported formats, troubleshooting, and exact limitations, see [playback documentation](packages/docs/architecture/venaryo-playback.md).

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

[Releases](https://github.com/isyuricunha/Venaryo/releases) lists Venaryo's published versions and release notes. See the [changelog](CHANGELOG.md) for changes and the [release runbook](docs/releasing.md) for how they are published. Venaryo uses tags of the form `venaryo-vX.Y.Z`. Published containers use `ghcr.io/isyuricunha/venaryo:vX.Y.Z`; `latest` tracks the most recently promoted stable image. GitHub Releases and image publication are separate outcomes. To pin an image, use a published version tag or the multi-architecture digest from the successful publish job’s [Actions summary](https://github.com/isyuricunha/Venaryo/actions/workflows/release.yml) or [GitHub Packages](https://github.com/users/isyuricunha/packages/container/package/venaryo). Build from source if the image for your version has not been published.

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
