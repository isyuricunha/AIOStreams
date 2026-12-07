# Venaryo FFmpeg runtime and image boundary

The default image stays unchanged. Its production stage is distroless Debian 13.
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

The paths do not enable processing. Leave `VENARYO_HTTP_PLAYBACK_ENABLED=false`
while validating and follow the existing viewer/origin authorization settings
before opting in. For a source checkout with frozen workspace dependencies
installed, run the existing local fixtures from the repository root:

```sh
pnpm install --frozen-lockfile
(cd packages/core && node --import tsx --test --test-force-exit --import ./test/setup.ts src/playback/local-ffmpeg-capabilities.test.ts src/playback/exact-source-probe.test.ts src/playback/hls-worker.test.ts)
```

The fixtures exercise native listing, probing and remux/encode against owned
synthetic media, including decoding emitted HLS. Confirm that the executable
checks passed and the native tests were not skipped. This is not a substitute
for playing an eligible file through the intended first-party browser and proxy.

## What a separate local-build image would need

Do not bind-mount only a dynamically linked FFmpeg binary into the default
image. A compatible glibc version does not supply its complete library tree.
Copying a host's `/usr/lib` into distroless is not a supported alternative.

The simplest candidate is a separate opt-in Debian 13 slim runtime with the
Debian `ffmpeg` package and its native dependency closure installed in that
image. Reuse the existing application build, keep the same default production
stage and entrypoint behavior, and preserve package copyright notices. This
would be larger than the distroless image. A minimal custom FFmpeg build would
require separately testing and maintaining the selected demuxers, decoders,
parsers, bitstream filters, software x264/AAC, HLS muxer, and loopback HTTP
input and output. Listing codecs at build time would not be sufficient.

No alternate target is supplied here: a local native binary check cannot verify
an OCI build. Before shipping such a target, use native amd64 and arm64
validation runners to build it with no registry export or credentials, load it
only into each runner's local image store, and test the exact files in the built
image. Verify the default image still starts and ships no FFmpeg; on the alternate
image check the actual architecture, binary startup, unresolved libraries, the
software probes and decoded HLS fixtures, and HLS shutdown cleanup. Keep the
workflow read-only and omit pushes, writable package permissions, publish/release
inputs, and deployment actions. See [Docker build targets](https://docs.docker.com/build/building/multi-stage/)
and [the local image output](https://docs.docker.com/reference/cli/docker/buildx/build/).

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
No image has been published as part of this setup.
