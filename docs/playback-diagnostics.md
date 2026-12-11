# Playback failure diagnostics

Venaryo records structured, sanitized `playback_attempt` events. A browser
`MediaError` is not evidence of a particular codec or upstream HTTP failure:
error 4 (`MEDIA_ERR_SRC_NOT_SUPPORTED`) is deliberately ambiguous.

## Exact preparation

For authenticated, named preparation, the existing `reason` and `result`
remain stable. Optional server-owned evidence identifies the failing boundary:

| Field | Meaning |
| --- | --- |
| `stage` | `resolve`, `open`, `probe`, or `plan` |
| `policyDetail` | A fixed transport policy code, such as `dns-nonpublic`, `header-disallowed`, `redirect-limit`, `redirect-downgrade`, or `grant-missing` |
| `probeCode` | Fixed exact-source probe failure code, such as `input-read`, `input-limit`, or `backend-failed` |
| `planDetail` | `audio-repair-tracks`, `relay-incompatible`, `software-plan-unavailable`, or `no-compatible-plan` |
| `httpStatus` | Observed upstream 4xx/5xx status where available; on client HLS events this is instead a client-reported status |

A policy refusal is not proof that the media does not exist. DNS resolution
failure is distinct from rejection of a non-public DNS answer. No public
address, redirect, header, TLS, authentication, size, or track-preservation
policy is relaxed by this change.

Only allowlisted evidence is projected. Logs never include raw provider URLs,
signed query strings, headers, error messages, FFmpeg stderr, or raw user and
source identifiers. Source/addon labels remain process-local HMACs. Correlate
events by the opaque source label and time within a server process; this is not
a durable cross-restart identity.

Example (illustrative, not a production record):

```json
{"event":"playback_attempt","mode":"unknown","reason":"mediated-http-not-authorized","result":"failed","stage":"open","policyDetail":"redirect-downgrade"}
```

## Browser recovery

A redacted mediated-only source that cannot be prepared reports
`mediated-prepare-unavailable`; it must not be opened as an original direct
URL. The named fallback preserves terminal renderer/lease diagnostics when
handing an already-running attempt back to native recovery. The existing
bounded same-source retry, fresh authorization, position preservation,
cancellation and grant retirement remain in effect. The new mediated-only
failure code does not authorize an additional named startup retry.

Browser startup receipts remain unverified reports tied to a signed selection.
They are not complete playback-session telemetry. A server preparation
diagnostic does not prove the first video frame was rendered. Worker and
browser evidence remain distinct. The HTTP response contract is unchanged.

## Validation

Run the core playback suite, server native/runtime/policy/log and HLS route
suites, and the web Venaryo suite. The native fixtures generate their own media
and test protected ranges, FFprobe, FFmpeg decoding, remux, audio conversion,
multiple containers, cancellation and cleanup; the web tests exercise the
engine state machine with controlled renderer events.

- https://developer.mozilla.org/en-US/docs/Web/API/MediaError/code
- https://www.rfc-editor.org/rfc/rfc9110.html
