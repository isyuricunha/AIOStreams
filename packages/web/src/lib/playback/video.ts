import { createProgressWatchdog } from './progress-watchdog.js';
import {
  canObserveMissingAudio,
  createAudioDecodeWatchdog,
  decodedAudioEvidence,
} from './browser-media-evidence.js';
import {
  hlsDiagnostic,
  nativeDiagnostic,
  startupDeadline,
  type StartupDiagnostic,
} from './startup-diagnostic.js';
import { t } from '@lingui/core/macro';
import type React from 'react';
import type HlsRenderer from 'hls.js';
import { currentHost } from '@/lib/hosts';
import type { VideoFit } from '@/lib/settings';
import {
  embeddedSubtitles,
  readsOwnSubtitles,
  type EmbeddedSubtitles,
} from '@/lib/subtitles/embedded';
import type { FileSubtitle } from '@/lib/subtitles/file-subtitle';
import {
  checkSubtitleFile,
  readSubtitleFile,
  READABLE_SUBTITLE_TYPES,
} from '@/lib/subtitles/files';
import {
  subtitleHeight,
  subtitleLine,
  subtitleScale,
} from '@/lib/subtitles/style';
import { videoSurface, type SubtitleLayer } from '@/lib/subtitles/surface';
import type {
  EngineFactory,
  EngineFile,
  EngineState,
  EngineTrack,
  ServerSubtitle,
} from './engine';
import { ownTrackLabel } from './controller';
import {
  browserMediaRoute,
  browserVideoTimeline,
  waitForPublishedVodPosition,
  type HlsRenderConfig,
} from './video-hls-policy';
import {
  canFullscreen,
  isFullscreen,
  onFullscreenChange,
  toggleDocumentFullscreen,
} from './fullscreen';
import {
  drawSubtitle,
  ownLines,
  ownSubtitleTrack,
  ownTrackLost,
} from './page-subtitles';

/** A cue would show `{\an8}`-style tags as text. */
const cueText = (text: string) => text.replace(/\{\\[^}]*\}/g, '');

/** HLS through the browser’s Media Source renderer, until the next file. */
async function openHls(
  el: HTMLVideoElement,
  file: EngineFile,
  config: HlsRenderConfig,
  current: () => boolean,
  failed: (error: string, diagnostic: StartupDiagnostic) => void,
  observePlaylist: (live: boolean, durationSeconds: number) => void,
  signal: AbortSignal,
  onAudioTracks: (renderer: HlsRenderer | null) => void
): Promise<HlsRenderer | null> {
  const Hls = await import('hls.js').then(
    ({ default: renderer }) => renderer,
    () => undefined
  );
  if (!current()) return null;
  if (!Hls?.isSupported()) {
    failed(browserCannot(), hlsDiagnostic('otherError'));
    return null;
  }
  if (file.progressiveVodHls && config.startPosition > 0) {
    const ready = await waitForPublishedVodPosition(
      file.url,
      config.startPosition,
      signal
    );
    if (!current() || signal.aborted) return null;
    if (!ready) {
      failed(streamStopped(), hlsDiagnostic('networkError'));
      return null;
    }
  }
  // Keep the existing subtitle, interstitial and protected-media policies.
  // Only enable the extra demuxing and audio rendition controllers needed
  // for ordinary multi-rendition HLS playback.
  const hls = new Hls({
    ...config,
    subtitleTrackController: undefined,
    subtitleStreamController: undefined,
    timelineController: undefined,
    emeEnabled: false,
    emeController: undefined,
    cmcdController: undefined,
    interstitialsController: undefined,
    contentSteeringController: undefined,
    iframeController: undefined,
    enableWebVTT: false,
    enableIMSC1: false,
    enableCEA708Captions: false,
  });
  const reportAudio = () => {
    if (current() && !signal.aborted) onAudioTracks(hls);
  };
  hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, reportAudio);
  hls.on(Hls.Events.AUDIO_TRACK_SWITCHING, reportAudio);
  hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, reportAudio);
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (current() && data.fatal)
      failed(streamStopped(), hlsDiagnostic(data.type, data.response?.code));
  });
  if (config.liveDurationInfinity) {
    hls.on(Hls.Events.LEVEL_LOADED, (_, { details }) => {
      if (current()) observePlaylist(details.live, details.totalduration);
    });
  }
  try {
    hls.loadSource(file.url);
    hls.attachMedia(el);
    return hls;
  } catch {
    hls.destroy();
    if (current() && !signal.aborted) {
      onAudioTracks(null);
      failed(browserCannot(), hlsDiagnostic('otherError'));
    }
    return null;
  }
}

/** Null before the video says. */
function bufferedAhead(el: HTMLVideoElement): number | null {
  const { buffered, currentTime } = el;
  for (let i = 0; i < buffered.length; i++)
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i))
      return (buffered.end(i) - currentTime) * 1000;
  return buffered.length ? 0 : null;
}

const browserCannot = () =>
  t({
    comment: 'Follows "Playback failed:"',
    message:
      'this version could not be played with the available playback methods. Try another version or player.',
  });

const streamStopped = () =>
  t({
    comment: 'Follows "Playback failed:"',
    message: 'the stream stopped loading',
  });

const HLS = 'application/vnd.apple.mpegurl';

const LINK_TYPES = new Map([
  ['m3u8', HLS],
  ['m3u', HLS],
  ['ts', 'video/mp2t'],
]);

function linkType(url: string): string | undefined {
  const name = url.split(/[?#]/)[0].split('/').pop() ?? '';
  return LINK_TYPES.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
}

/** A failed load from another site hides its cause, but a link's type can be asked about. */
function declinesLink(el: HTMLVideoElement, url: string): boolean {
  const type = linkType(url);
  return !!type && !el.canPlayType(type);
}

interface AudioTrack {
  enabled: boolean;
  label: string;
  language: string;
}

interface AudioTrackList extends EventTarget {
  readonly length: number;
  [index: number]: AudioTrack;
}

const audioTracksOf = (video: HTMLVideoElement) =>
  (video as { audioTracks?: AudioTrackList }).audioTracks;

const listed = (list: AudioTrackList) =>
  Array.from({ length: list.length }, (_, i) => list[i]);

interface FileTrack {
  id: string;
  label: string;
  track: TextTrack;
  text: string;
}

function trackElement(
  video: HTMLVideoElement,
  subtitle: ServerSubtitle
): HTMLTrackElement {
  const track = document.createElement('track');
  track.kind = 'subtitles';
  track.src = subtitle.url;
  track.label = subtitle.label;
  if (subtitle.lang) track.srclang = subtitle.lang;
  video.append(track);
  return track;
}

/**
 * The page's own `<video>`. Styled scripts and a file's own pictures draw in
 * layers over it; text shows as its text tracks.
 */
export function videoEngine(
  video: React.RefObject<HTMLVideoElement | null>
): EngineFactory {
  return (emit) => {
    let file: EngineFile | null = null;
    let subtitles: ServerSubtitle[] = [];
    let elements: HTMLTrackElement[] = [];
    let files: FileTrack[] = [];
    let delayMs = 0;
    let height = subtitleHeight();
    let sizeScale = subtitleScale();
    let fit: VideoFit | undefined;
    let line = subtitleLine();
    let layer: SubtitleLayer | null = null;
    let assFailed = false;
    let embedded: EmbeddedSubtitles | null = null;
    let ownTracks: FileSubtitle[] = [];
    // The one shown as text goes through this track; a video's text tracks can't be removed.
    let ownText: { el: HTMLVideoElement; track: TextTrack } | null = null;
    let stopOwnText = () => {};
    let detach = () => {};
    let setIntent: ((paused: boolean) => void) | undefined;
    let hls: HlsRenderer | null = null;
    let hlsAudio: HlsRenderer | null = null;
    // Rendition IDs are scoped to the advertised group. An ordinal alone
    // could select a different language after an adaptive level change.
    const renditionId = (track: { groupId: string; id: number }) =>
      JSON.stringify(['hls-audio', track.groupId, track.id]);
    const dropHls = () => {
      hlsAudio = null;
      hls?.destroy();
      hls = null;
    };
    // A text track's cues load late, so each one remembers the shift it has.
    const shifted = new WeakMap<TextTrack, number>();
    // Browsers disagree on where a cue the file leaves unplaced goes.
    const placed = new WeakSet<VTTCue>();

    const textTracks = () => [
      ...elements.map((e) => e.track),
      ...files.map((f) => f.track),
      ...(ownText ? [ownText.track] : []),
    ];
    const shiftCues = () => {
      for (const track of textTracks()) {
        const cues = track.cues;
        if (!cues?.length) continue;
        const by = (delayMs - (shifted.get(track) ?? 0)) / 1000;
        if (!by) continue;
        for (const cue of Array.from(cues)) {
          cue.startTime += by;
          cue.endTime += by;
        }
        shifted.set(track, delayMs);
      }
    };
    const placeCue = (vtt: VTTCue) => {
      if (vtt.line !== 'auto' && !placed.has(vtt)) return;
      placed.add(vtt);
      vtt.snapToLines = false;
      vtt.line = line;
      vtt.lineAlign = 'end';
    };
    const placeCues = () => {
      for (const track of textTracks())
        for (const cue of Array.from(track.cues ?? [])) placeCue(cue as VTTCue);
    };
    const hideOwnText = () => {
      stopOwnText();
      stopOwnText = () => {};
      const track = ownText?.track;
      if (!track) return;
      // A disabled track has no cues to remove.
      track.mode = 'hidden';
      for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
      track.mode = 'disabled';
      shifted.delete(track);
    };
    const showOwnText = (
      el: HTMLVideoElement,
      reading: EmbeddedSubtitles,
      number: number
    ) => {
      if (ownText?.el !== el)
        ownText = { el, track: el.addTextTrack('subtitles') };
      const { track } = ownText;
      const stop = reading.read(number, {
        events(events) {
          const by = (shifted.get(track) ?? 0) / 1000;
          for (const event of events) {
            const text = cueText(event.text);
            if (!text) continue;
            const cue = new VTTCue(
              event.startMs / 1000 + by,
              event.endMs / 1000 + by,
              text
            );
            track.addCue(cue);
            placeCue(cue);
          }
          shiftCues();
        },
        lost: ownTrackLost,
      });
      if (!stop) return false;
      stopOwnText = stop;
      track.mode = 'showing';
      return true;
    };
    const listTracks = () => {
      const audio = video.current && audioTracksOf(video.current);
      const audioTracks = audio ? listed(audio) : [];
      const renditions = hlsAudio?.audioTracks ?? [];
      const audioEntries: EngineTrack[] = renditions.length
        ? renditions.map((track, i) => ({
            id: renditionId(track),
            type: 'audio',
            label: ownTrackLabel(track.name, track.lang, i + 1),
            lang: track.lang,
            title: track.name,
            default: track.default,
            codec: track.audioCodec,
          }))
        : audioTracks.map((t, i) => ({
            id: String(i),
            type: 'audio',
            label: ownTrackLabel(t.label, t.language, i + 1),
            lang: t.language,
            title: t.label,
          }));
      const tracks: EngineTrack[] = [
        ...audioEntries,
        ...ownTracks.map(ownSubtitleTrack),
        ...files.map(({ id, label }) => ({
          id,
          type: 'subtitle' as const,
          label,
          external: true,
        })),
      ];
      emit({ type: 'tracks', tracks });
      const on = renditions.length
        ? (hlsAudio?.audioTrack ?? -1)
        : audioTracks.findIndex((t) => t.enabled);
      set({ audio: audioEntries[on]?.id ?? null });
    };
    const onTrackLoad = () => {
      placeCues();
      shiftCues();
    };
    const setSubtitle = (id: string | null) => {
      const at = subtitles.findIndex((s) => s.id === id);
      layer?.destroy();
      layer = null;
      hideOwnText();
      const el = video.current;
      const picked = drawSubtitle(
        id,
        { own: ownTracks, embedded, server: subtitles },
        el && videoSurface(el),
        { delayMs, height, scale: sizeScale },
        {
          assFailed,
          onAssFail() {
            assFailed = true;
            setSubtitle(id);
          },
        }
      );
      layer = picked.layer;
      const own = picked.own;
      if (!picked.drawn && el && own && embedded && own.kind !== 'pgs')
        showOwnText(el, embedded, own.number);
      const shown = layer ? undefined : elements[at];
      if (shown && shown.readyState >= HTMLTrackElement.LOADED) {
        const fresh = shown.cloneNode() as HTMLTrackElement;
        fresh.addEventListener('load', onTrackLoad);
        shown.removeEventListener('load', onTrackLoad);
        shown.replaceWith(fresh);
        elements[at] = fresh;
      }
      elements.forEach((e, i) => {
        e.track.mode =
          !layer && subtitles[i]?.id === id ? 'showing' : 'disabled';
      });
      for (const f of files)
        f.track.mode = f.id === id ? 'showing' : 'disabled';
      shiftCues();
      set({ subtitle: id });
    };
    const set = (state: EngineState) => emit({ type: 'state', state });
    const removeElements = () => {
      for (const e of elements) e.remove();
      elements = [];
      layer?.destroy();
      layer = null;
      hideOwnText();
      embedded?.close();
      embedded = null;
      ownTracks = [];
    };

    return {
      load(next) {
        const el = video.current;
        if (!el) return;
        detach();
        dropHls();
        removeElements();
        file = next;
        set({ pausedFrameReady: false });
        subtitles = next.subtitles;
        delayMs = next.subtitleDelayMs;
        elements = subtitles.map((s) => trackElement(el, s));
        if (next.volume) {
          el.volume = Math.min(1, next.volume.volume);
          el.muted = next.volume.muted;
        }
        if (readsOwnSubtitles(next.source)) {
          const opened = embeddedSubtitles(
            next.url,
            next.headers,
            currentHost().fetchFile
          );
          embedded = opened;
          void opened.subtitles.then((found) => {
            if (embedded !== opened) return;
            ownTracks = found;
            if (ownTracks.length) listTracks();
          });
        }
        const loaded = () => {
          const reading = embedded;
          if (!reading) return emit({ type: 'loaded' });
          void reading.listed().then(() => {
            if (embedded === reading) emit({ type: 'loaded' });
          });
        };
        // Each read is a new snapshot, whose ranges may have merged since the last.
        const buffered = () => {
          const ranges = el.buffered;
          return Array.from({ length: ranges.length }, (_, i) => ({
            startMs: ranges.start(i) * 1000,
            endMs: ranges.end(i) * 1000,
          }));
        };
        const timeline = browserVideoTimeline(next);
        const monitored =
          !next.source.IsInfiniteStream &&
          !!(next.source.VenaryoOfferId || next.progressiveVodHls);
        const deadline = startupDeadline(() => {
          if (file === next) emit({ type: 'startup-delay' });
        });
        const watchdog = createProgressWatchdog();
        const audioWatchdog = createAudioDecodeWatchdog();
        let played = false;
        let terminal = false;
        const resetProgress = () => {
          watchdog.reset();
          audioWatchdog.reset();
        };
        const observeProgress = () => {
          const positionMs = el.currentTime * 1000;
          const observation = watchdog.sample({
            nowMs: performance.now(),
            positionMs,
            durationMs: timeline.durationMs(el.duration),
            eligible:
              played &&
              !terminal &&
              file === next &&
              !el.paused &&
              !el.seeking &&
              !el.ended &&
              !el.error &&
              el.playbackRate > 0 &&
              document.visibilityState === 'visible',
          });
          if (observation === 'stalled')
            emit({ type: 'playback-stalled', positionMs });
          else if (observation === 'resumed')
            emit({ type: 'playback-resumed' });
          if (
            audioWatchdog.sample({
              nowMs: performance.now(),
              positionMs,
              durationMs: timeline.durationMs(el.duration),
              frames: el.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
              decodedBytes: (
                el as HTMLVideoElement & {
                  webkitAudioDecodedByteCount?: number;
                }
              ).webkitAudioDecodedByteCount,
              eligible:
                played &&
                !terminal &&
                file === next &&
                !next.progressiveVodHls &&
                !next.source.VenaryoRequiresMediation &&
                linkType(next.url) !== HLS &&
                canObserveMissingAudio(el),
            })
          )
            emit({ type: 'audio-decode-unobserved', positionMs });
        };
        const progressTimer =
          next.monitorProgress && !next.source.IsInfiniteStream
            ? setInterval(observeProgress, 1000)
            : undefined;
        let playGeneration = 0;
        const play = () => {
          const at = ++playGeneration;
          void el.play().catch((error: unknown) => {
            if (
              file === next &&
              at === playGeneration &&
              error instanceof DOMException &&
              error.name === 'NotAllowedError'
            ) {
              deadline.pause();
              set({ paused: true, waiting: false });
            }
          });
        };
        setIntent = (paused) => {
          ++playGeneration;
          if (paused) {
            deadline.pause();
            el.pause();
          } else {
            if (monitored) deadline.arm();
            play();
          }
        };
        if (monitored && !next.paused) deadline.arm();
        const reportDuration = () =>
          set({ durationMs: timeline.durationMs(el.duration) });
        const pausedFrame = () => {
          if (
            next.paused &&
            !next.source.IsInfiniteStream &&
            el.paused &&
            !el.seeking &&
            el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            Math.abs(el.currentTime * 1000 - next.startMs) < 250
          )
            set({ pausedFrameReady: true });
        };
        const handlers: Record<string, () => void> = {
          loadedmetadata: () => {
            // Growing HLS delegates the initial position to hls.js before it loads a segment.
            if (!next.progressiveVodHls && next.startMs)
              el.currentTime = next.startMs / 1000;
            reportDuration();
            listTracks();
            loaded();
          },
          durationchange: reportDuration,
          playing: () => {
            played = true;
            deadline.close();
            embedded?.setPlaying(true);
            set({ started: true, paused: false, waiting: false });
          },
          pause: () => {
            resetProgress();
            set({ paused: true });
          },
          play: () => {
            resetProgress();
            set({ paused: false });
          },
          seeking: resetProgress,
          seeked: () => {
            resetProgress();
            pausedFrame();
          },
          loadeddata: pausedFrame,
          waiting: () => set({ waiting: true }),
          canplay: () => {
            set({ waiting: false });
            pausedFrame();
          },
          timeupdate: () => {
            embedded?.setPosition(el.currentTime * 1000, bufferedAhead(el));
            emit({
              type: 'position',
              positionMs: el.currentTime * 1000,
              buffered: buffered(),
            });
          },
          progress: () => emit({ type: 'position', buffered: buffered() }),
          volumechange: () => set({ volume: el.volume, muted: el.muted }),
          ratechange: () => set({ rate: el.playbackRate }),
          ended: () => {
            terminal = true;
            emit(
              timeline.acceptsEnd()
                ? { type: 'ended' }
                : { type: 'failed', error: streamStopped() }
            );
          },
          error: () => {
            terminal = true;
            deadline.close();
            const diagnostic = nativeDiagnostic(el.error?.code);
            if (!diagnostic) return;
            // A file the browser can't read may still play as the server converts it.
            if (
              !next.source.IsInfiniteStream &&
              el.error?.code !== MediaError.MEDIA_ERR_NETWORK
            )
              return emit({
                type: 'unplayable',
                reason: browserCannot(),
                diagnostic,
                positionMs: el.currentTime ? el.currentTime * 1000 : undefined,
              });
            emit({
              type: 'failed',
              error: browserCannot(),
              unsupported: declinesLink(el, next.url),
              diagnostic,
            });
          },
        };
        for (const [event, handler] of Object.entries(handlers))
          el.addEventListener(event, handler);
        const audio = audioTracksOf(el);
        const audioEvents = ['addtrack', 'removetrack', 'change'];
        for (const event of audioEvents)
          audio?.addEventListener(event, listTracks);
        for (const e of elements) e.addEventListener('load', onTrackLoad);
        const onFullscreen = () => set({ fullscreen: isFullscreen() });
        const stopFullscreen = onFullscreenChange(onFullscreen);
        const opening = new AbortController();
        if (progressTimer !== undefined)
          document.addEventListener('visibilitychange', resetProgress);
        detach = () => {
          clearInterval(progressTimer);
          document.removeEventListener('visibilitychange', resetProgress);
          terminal = true;
          opening.abort();
          deadline.close();
          setIntent = undefined;
          for (const [event, handler] of Object.entries(handlers))
            el.removeEventListener(event, handler);
          for (const event of audioEvents)
            audio?.removeEventListener(event, listTracks);
          for (const e of elements) e.removeEventListener('load', onTrackLoad);
          stopFullscreen();
        };
        onFullscreen();
        if (next.recovery) {
          el.defaultPlaybackRate = next.recovery.rate;
          el.playbackRate = next.recovery.rate;
        }
        el.autoplay = !next.paused;
        if (next.paused) set({ paused: true });
        const playlist = linkType(next.url) === HLS;
        const route = browserMediaRoute(next, {
          playlist,
          nativeHls: playlist && !!el.canPlayType(HLS),
        });
        if (route.kind === 'unavailable') {
          deadline.close();
          emit({
            type: 'failed',
            error: browserCannot(),
            unsupported: true,
            diagnostic: { reason: 'native-source-unusable' },
          });
        } else if (route.kind === 'hls.js') {
          void openHls(
            el,
            next,
            route.config,
            () => file === next,
            (error, diagnostic) => {
              terminal = true;
              deadline.close();
              emit({
                type: 'failed',
                error,
                diagnostic,
                unsupported: !el.readyState,
              });
            },
            (live, durationSeconds) => {
              timeline.observePlaylist(live, durationSeconds);
              reportDuration();
            },
            opening.signal,
            (renderer) => {
              hlsAudio = renderer;
              listTracks();
            }
          ).then((opened) => {
            if (file === next) {
              hls = opened;
              if (opened && monitored && !next.paused && playGeneration === 0)
                play();
            } else opened?.destroy();
          });
        } else {
          el.src = next.url;
          if (monitored && !next.paused) play();
        }
      },
      // Browsers keep a closed player in their media controls until its video drops the stream.
      close() {
        detach();
        detach = () => {};
        dropHls();
        removeElements();
        file = null;
        const el = video.current;
        if (!el) return;
        el.pause();
        el.removeAttribute('src');
        el.load();
      },
      setPaused(paused) {
        if (setIntent) return setIntent(paused);
        const el = video.current;
        if (!el) return;
        if (paused) el.pause();
        else void el.play().catch(() => {});
      },
      seek(ms) {
        if (video.current) video.current.currentTime = ms / 1000;
      },
      setVolume(volume, muted) {
        const el = video.current;
        if (!el) return;
        el.volume = Math.min(1, volume);
        el.muted = muted;
      },
      setRate(rate) {
        if (video.current) video.current.playbackRate = rate;
      },
      setAudio(id) {
        if (hlsAudio?.audioTracks.length) {
          const index = hlsAudio.audioTracks.findIndex(
            (track) => renditionId(track) === id
          );
          if (index >= 0) {
            hlsAudio.audioTrack = index;
            set({ audio: id });
          }
          return;
        }
        const audio = video.current && audioTracksOf(video.current);
        if (!audio) return;
        listed(audio).forEach((t, i) => (t.enabled = String(i) === id));
        set({ audio: id });
      },
      setSubtitle,
      setSubtitles(next) {
        const el = video.current;
        if (!file || !el) return;
        for (const s of next.slice(subtitles.length)) {
          const track = trackElement(el, s);
          track.addEventListener('load', onTrackLoad);
          elements.push(track);
        }
        subtitles = next;
      },
      setSubtitleDelay(ms) {
        delayMs = ms;
        shiftCues();
        layer?.setDelay(ms);
      },
      setStyle({ subtitleStyle, fit: nextFit, height: next }) {
        height = next;
        sizeScale = subtitleScale(subtitleStyle);
        line = subtitleLine(subtitleStyle, next);
        placeCues();
        layer?.setHeight(next);
        layer?.setScale(sizeScale);
        if (nextFit !== fit) layer?.place();
        fit = nextFit;
      },
      toggleFullscreen: canFullscreen() ? toggleDocumentFullscreen : undefined,
      ...(document.pictureInPictureEnabled && {
        togglePictureInPicture() {
          const el = video.current;
          if (!el) return;
          if (document.pictureInPictureElement === el)
            void document.exitPictureInPicture().catch(() => {});
          else void el.requestPictureInPicture().catch(() => {});
        },
      }),
      ownText: (id) => files.find((f) => f.id === id)?.text ?? null,
      ...ownLines(() => embedded),
      subtitleFiles: {
        types: READABLE_SUBTITLE_TYPES,
        add: async (added) => {
          checkSubtitleFile(added, READABLE_SUBTITLE_TYPES);
          const { text, cues } = await readSubtitleFile(added);
          const el = video.current;
          if (!el) return;
          const track = el.addTextTrack('subtitles', added.name);
          track.mode = 'hidden';
          for (const cue of cues)
            track.addCue(
              new VTTCue(cue.startMs / 1000, cue.endMs / 1000, cue.text)
            );
          const id = `file:${files.length}`;
          files = [...files, { id, label: added.name, track, text }];
          listTracks();
          placeCues();
          setSubtitle(id);
        },
      },
      stats: {
        get pages() {
          return [{ id: 'browser-playback', label: t`Playback` }];
        },
        read: async () => {
          const el = video.current;
          if (!el || !file) return [];
          const ready = el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
          const decoded = decodedAudioEvidence(
            ready,
            (
              el as HTMLVideoElement & {
                webkitAudioDecodedByteCount?: number;
              }
            ).webkitAudioDecodedByteCount
          );
          const audio = hlsAudio?.audioTracks.length
            ? hlsAudio.audioTracks.length
            : audioTracksOf(el)?.length;
          const quality = el.getVideoPlaybackQuality?.();
          const audioStatus =
            decoded.state === 'observed'
              ? t`Decoded data observed`
              : decoded.state === 'not-observed'
                ? t`No decoded data observed`
                : decoded.state === 'pending'
                  ? t`Waiting for media`
                  : t`Not available`;
          return [
            {
              label: t`Browser renderer`,
              value: hls ? 'HLS (MSE)' : t`Native media`,
            },
            ...(ready && el.videoWidth && el.videoHeight
              ? [
                  {
                    label: t`Resolution`,
                    value: `${el.videoWidth} × ${el.videoHeight}`,
                  },
                ]
              : []),
            ...(ready && quality
              ? [
                  {
                    label: t`Dropped frames`,
                    value: `${quality.droppedVideoFrames} / ${quality.totalVideoFrames}`,
                  },
                ]
              : []),
            {
              label: t`Audio decoding`,
              value: audioStatus,
            },
            ...(decoded.bytes !== undefined
              ? [
                  {
                    label: t`Decoded audio bytes`,
                    value: decoded.bytes.toLocaleString(),
                  },
                ]
              : []),
            {
              label: t`Audio tracks exposed by renderer`,
              value:
                ready && audio !== undefined
                  ? audio.toLocaleString()
                  : t`Not available`,
            },
            {
              label: t`Volume`,
              value: el.muted ? t`Muted` : `${Math.round(el.volume * 100)}%`,
            },
          ];
        },
      },
      monitorsProgress: true,
      fits: true,
    };
  };
}
