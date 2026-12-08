# Venaryo FFmpeg runtime and image boundary

The Dockerfile offers two distinct targets. The Compose quick start uses
`venaryo-local`, which includes FFmpeg and FFprobe. The minimal `production`
target is distroless Debian 13.
The `ffprobe` stage builds a minimized FFprobe from pinned FFmpeg source and
copies it to `/usr/local/bin/ffprobe`. It does **not** build or copy the FFmpeg
encoder. The installed FFprobe cannot replace FFmpeg in a Venaryo worker.

## Verified native runtime

The tested installation is **Debian 13 on Linux amd64**, with Node 24 and
Debian's FFmpeg/FFprobe `7.1.5-0+deb13u1` at `/usr/bin/ffmpeg` and
`/usr/bin/ffprobe`. Both binaries use the x86-64 ELF loader and glibc 2.41. The
host package environment supplies their shared libraries, including libavcodec,
libavformat and `libx264.so.164`; there were no unresolved dependencies. The
binary includes the software `libx264` and `aac` encoders and the demuxing,
decoding and muxing support exercised by the Venaryo test fixtures. That result
is not evidence of hardware acceleration or support for every media source.

Debian also lists [FFmpeg on arm64](https://packages.debian.org/trixie/arm64/ffmpeg)
with its native dependencies. Package availability is not a validation of the
worker on ARM64, and the amd64 results do not establish compatibility with a
specific older CPU. Validate on the actual installation and architecture. Use
the current security-maintained Debian stable package rather than pinning the
older tested binary from this note.

### Use a native Debian 13 runtime

Install FFmpeg on the **same Debian runtime that runs the app**, not just on the
host outside a container. On a Debian 13 system that you administer:

```sh
sudo apt-get update
sudo apt-get install --no-install-recommends ffmpeg
/usr/bin/ffmpeg -version
/usr/bin/ffprobe -version
```

Set the executable paths for that application instance:

```dotenv
VENARYO_FFMPEG_PATH=/usr/bin/ffmpeg
FFPROBE_PATH=/usr/bin/ffprobe
```

Processing is enabled by default for eligible authenticated, server-resolved
public HTTP(S) sources when the runtime is available. Set `VENARYO_HTTP_PLAYBACK_ENABLED=false` to explicitly
disable it during operator maintenance. For a source checkout with frozen workspace dependencies
installed, run the existing local fixtures from the repository root:

```sh
pnpm install --frozen-lockfile
(cd packages/core && node --import tsx --test --test-force-exit --import ./test/setup.ts src/playback/local-ffmpeg-capabilities.test.ts src/playback/exact-source-probe.test.ts src/playback/hls-worker.test.ts)
```

The fixtures exercise native listing, probing and remux/encode against owned
synthetic media, including decoding emitted HLS. Confirm that the executable
checks passed and the native tests were not skipped. This is not a substitute
for playing an eligible file through the intended first-party browser and proxy.

## Build the Venaryo container

Do not bind-mount only a dynamically linked FFmpeg binary into the minimal
image. A compatible glibc version does not supply its complete library tree.
Copying a host's `/usr/lib` into distroless is not a supported alternative.

The `venaryo-local` target uses [the official Node 24 Debian 13 slim image](https://github.com/nodejs/docker-node)
at the same Node patch level as the application builder. It installs Debian's
signed `ffmpeg` package and runtime dependencies in the container, then copies
the existing application build and native sidecars. It is larger than the
distroless target. Explicitly select `venaryo-local` when building for Compose.

From the Git checkout, generate metadata with Node.js 24 before building and
loading the target on a Docker host with BuildKit. The generator needs no npm
packages or environment file. It records the current commit even if there is
no Venaryo release tag.

```sh
node scripts/generateMetadata.cjs &&
docker buildx build --load --target venaryo-local --tag venaryo:local .
```

This loads a local image; it does not push anything to a registry. The target
sets `VENARYO_FFMPEG_PATH=/usr/bin/ffmpeg` and `FFPROBE_PATH=/usr/bin/ffprobe`.
It does not enable Venaryo playback, grant origin access, or enable any
software mode. Verify your own settings before using it. To return to a previous compatible image, see the
[backup and rollback procedure](../content/docs/getting-started/deployment.mdx#updating).

On `Venaryo`, packaging checks build image targets on native amd64
and arm64 runners, using the runner-local image store only. It checks the
compiled entrypoint, native SQLite binding and media library loading, then
encodes and fully decodes generated MPEG-TS HLS with H.264 and AAC-LC. These
checks exercise the packaged executables without network or provider accounts;
they do not test the deployed application or an external browser. Only a
successful run on the respective architecture establishes that the image
passed these checks. The workflow does not publish images or deploy. See
[Docker build targets](https://docs.docker.com/build/building/multi-stage/) and
[the local image output](https://docs.docker.com/reference/cli/docker/buildx/build/).

## Redistribution

Debian's FFmpeg enables GPL components including libx264. Do not treat the
existing FFprobe build's license or the application's AGPL label as covering the
whole optional image. The [FFmpeg license guidance](https://ffmpeg.org/legal.html)
explains why the actual build options matter. Before redistributing a binary or
image, identify the exact packaged components and preserve their notices; arrange
access to matching corresponding source and applicable build/patch material for
the distributed versions, including [Debian FFmpeg](https://packages.debian.org/source/trixie/ffmpeg)
and [x264](https://packages.debian.org/trixie/x264). A link to whatever source is
latest is not a plan for providing the source of the actual released package.
Do not distribute an image until those obligations are met. For a released
image, verify the exact tag, digest, notices, and source material listed by the
[Venaryo release](https://github.com/isyuricunha/Venaryo/releases).
