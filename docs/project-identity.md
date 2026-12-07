# Venaryo identity and compatibility

Venaryo's application and release history are maintained in [isyuricunha/Venaryo](https://github.com/isyuricunha/Venaryo/tree/Venaryo). The repository rename does not change the upstream relationship. An upstream AIOStreams release, native client download, or public instance is not a Venaryo server release. Existing operator branding takes precedence over the new display default.

| Use of a name | Policy |
| --- | --- |
| Display identity | The default addon display name, server display fallback, web titles, installable web manifest labels, and repository documentation say Venaryo. User-configured names and logos remain authoritative. |
| Public release information | Only published, canonical Venaryo tags belong in the application's update feed. Desktop/mobile AIOStreams client packages retain their original names and upstream attribution; no fork-owned native binary is implied. |
| Wire or discovery contract | Do not rename Jellyfin extension routes, capability keys, client identifiers, HTTP headers, or existing manifest IDs to match display branding. A current client may rely on the exact value to negotiate playback. |
| Build identifiers | The workspace scopes and service key (including `@aiostreams/*` and Compose service `aiostreams`) remain compatible. These are not distribution claims. |
| Configuration or stored state | Existing environment variable names, profile IDs, database schemas, session keys, storage mounts, encrypted configurations, and browser history keys keep their meaning. A rebrand does not require resetting, moving, or re-encrypting user data. |
| Dependencies and attribution | The torrent/Usenet engine and helper programs keep their upstream names, pins, notices, and licenses. Upstream application updates are reviewed selectively, not automatically merged. |

A future change to a protocol or persisted identifier requires a compatibility and migration plan of its own. Text that looks like a brand name in source is not evidence that it is safe to replace.
