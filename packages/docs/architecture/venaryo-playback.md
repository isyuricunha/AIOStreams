# Venaryo playback architecture

Venaryo keeps AIOStreams as the catalog, source resolver, and player. The goal is to preserve original video and audio whenever the chosen client can play them. A new player UI, a separate media server, and changes to the external torrent/Usenet engine are not prerequisites.

## What the fork starts with

Baseline: [`8582a326d`](https://github.com/isyuricunha/AIOStreams/tree/8582a326dade7c82e74a5843c7043d5125aa0b6a), AIOStreams 2.38.1. The following describes that revision, not a promise about a later build.

- [Jellyfin resolution](../../server/src/routes/jellyfin/resolve.ts) already asks the authenticated user's engine for streams, orders the offered versions, and assigns stable source IDs. [PlaybackInfo](../../server/src/routes/jellyfin/playback.ts) identifies the selected source and enriches its tracks and subtitles. The stream and original/download routes redirect to a source; HLS routes return 501. [Media-source projection](../../core/src/jellyfin/media.ts) advertises direct playback, not server transcoding.
- [The web client](../../web/src/lib/playback/) already sends device profiles, consumes a compatible Jellyfin HLS response, and retries alternate sources. Extending the server is more useful than replacing that client. An app's willingness to accept HLS does not prove its compatibility with a specific HLS container, codec profile, or source.
- [Media information](../../core/src/media-info/) already includes an FFprobe runner, bounded jobs, native source readers, track indexes, chapters, and codec metadata. Some readers are deliberately limited to known, seekable release files. A missing range response, small file, or absent codec hint is not itself proof of a bad source.
- The production [Dockerfile](../../../Dockerfile) builds and ships a limited **ffprobe** binary, not **ffmpeg**. The separately versioned `aiostreams-engine` supplies torrent/Usenet operations, not a generic media processing API. Finding FFmpeg on a development machine does not establish availability in that image.

### Baseline verification

The root build passed and the core suite passed **126/126** on the baseline. The isolated runner blocked the `tsx` CLI's local IPC socket, so the same suite ran through Node's `--import tsx` loader; no test was removed. The normal CI invocation remains `pnpm -F core test`.

```sh
# From the repository root, after pnpm install --frozen-lockfile:
pnpm run build
(cd packages/core && node --import tsx --test --test-force-exit --import ./test/setup.ts 'src/**/*.test.ts')
```

These checks establish the starting point. They do not test conversion, external-client playback, hardware encoders, or production deployment.

## Contracts for implementation

The following are boundaries for the work, **not shipped runtime behavior**. Keep planning pure and request-specific; keep side effects in the existing server. No new public wire protocol is required.

| Owner | Input → output | Invariant |
| --- | --- | --- |
| Source probe | Authorized source and read budget → time-stamped health, reachability, seekability and optional measured tracks | Distinguish unknown, temporary failure and confirmed invalid media. Observe byte, time and concurrency limits. Scope caches to the source and its owner. Honor upstream header and IP restrictions. |
| Playback decision | Source facts, requested tracks, client capabilities, server/user policy and runtime capabilities → direct, remux, audio-only, video-only, full conversion, or no supported plan | Return target container/protocol, per-track copy/encode treatment and reasons. Prefer copying. Codec names alone do not establish profile, bit-depth, channel, HDR or bitrate compatibility. Never silently change the selected language or manufacture an incompatibility. |
| Source ordering and retry | Native candidates, media evidence, playback policy and visited IDs → stable order or bounded retry | A deliberate source selection takes precedence. Do not reorder on noisy observations, count user cancellation as a source error, or multiply retries across browser and server. Once playback bytes have started, a different source needs a new session; do not splice timelines. |
| Media delivery | An authorized plan and controlled input → scoped, cancellable server session | Start the process only on actual playback. Bind ownership, source, tracks and limits to the session. Limit workers, disk and lifetime; clean up on stop, timeout and shutdown. Existing shared memo IDs are lookup keys, **not** permission to start or stop processing. |
| Jellyfin projection | Client request, authorized source and concrete plan → native `MediaSourceInfo`, paths and session ID | Keep existing direct/download behavior when disabled. Advertise only actually deliverable methods; bind processing URLs to the owner without leaking the origin's credentials. Never store one device's decision in a shared source memo. |

Feed FFmpeg only controlled inputs, not arbitrary third-party URLs or request-supplied flags. Select the least costly **allowed** method. Only offer hardware encoders whose output has been validated on that runtime; a software fallback must satisfy the same limits and permissions. For HLS, support the requested segment container or decline it: an fMP4 client may ask for init data before the first media fragment. A local session registry requires routing later requests to the same process; it is not cross-replica state.

[Remux](https://github.com/lostb1t/remux/tree/96cd1c63a3cc54bd4e8c767cdf436a23bd32f552) is a reference, not a dependency. Its history provides useful regression cases: [requested HLS container](https://github.com/lostb1t/remux/issues/886), [guess vs. confirmed compatibility](https://github.com/lostb1t/remux/issues/748), and [header-bound media](https://github.com/lostb1t/remux/issues/799). Preserve upstream notices; reassess [FFmpeg redistribution terms](https://ffmpeg.org/legal.html) against the actual encoders and build configuration before distributing binaries.

## How to tell that integration is complete

1. With all new features disabled, compare source IDs and order, direct paths, headers, subtitles and downloads against the baseline. Browsing the catalog must not start an encoder.
2. Exercise direct, remux, audio-only, video-only and full conversion on owned local fixtures. Decode the produced media, check track selection, and verify the streams that should have been copied. A green unit test or a playlist returning 200 is insufficient.
3. Open the stream through a supported client, seek and stop; include missing FFmpeg, incompatible profiles, transient sources, cancellation, per-user isolation and resource cleanup. Document separately which native devices, architectures and encoders were actually tested. Disable processing and confirm that original direct playback is still available.

The `Venaryo` push workflow validates the core suite and application build. It neither publishes an image nor releases or deploys the application.
