/* eslint-disable lingui/no-unlocalized-strings -- media codec and channel identifiers, not UI text */
/** The generic Jellyfin profile's six-channel limit is not decoder evidence.
 * Negotiate surround only for managed MPEG-TS HLS with an explicit AAC claim. */
export async function supportsManagedAacSurround(
  capabilities: Pick<MediaCapabilities, 'decodingInfo'> | undefined,
  signal: AbortSignal
): Promise<boolean> {
  if (!capabilities || signal.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const stopped = new Promise<boolean>((resolve) => {
      cancel = () => resolve(false);
      signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(cancel, 300);
    });
    const supported = await Promise.race([
      capabilities
        .decodingInfo({
          type: 'media-source',
          audio: {
            contentType: 'audio/mp4; codecs="mp4a.40.2"',
            channels: '6',
            bitrate: 512_000,
            samplerate: 48_000,
          },
        })
        .then((info) => info.supported === true && info.smooth === true),
      stopped,
    ]);
    return supported && !signal.aborted;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}
