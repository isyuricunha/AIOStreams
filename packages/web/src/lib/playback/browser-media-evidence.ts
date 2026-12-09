/** Browser counters are optional, implementation-specific observations. A zero
 * count is not proof that the upstream file has no audio, and a positive count
 * is not proof of audible output. Do not use these facts as a failover trigger. */
export function decodedAudioEvidence(ready: boolean, value: unknown) {
  if (!ready) return { state: 'pending' } as const;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    return { state: 'unavailable' } as const;
  return {
    state: value === 0 ? 'not-observed' : 'observed',
    bytes: value,
  } as const;
}
