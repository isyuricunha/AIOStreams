# Browser playback recovery

Automatic startup recovery and mediated preparation are independent. A fresh,
unnamed **Play** action on a film or episode in the same-origin HTTPS web player
can advance to one ordered alternate when the renderer chain reports a terminal
startup failure. This is not an HTTP health verdict: it does not mark an addon
globally unhealthy, reorder a shared stream list, or change saved preferences.

Automatic mediated preparation remains negotiated and movie-only. If that
capability is unavailable or preparation is declined, the native startup
recovery remains available. Explicitly selected sources, resumed sessions,
playlists, live channels, external players and manually chosen quality do not
acquire the new automatic startup intent. The existing playback and recovery
paths remain in place. A replacement is named, and the automatic action is not
passed on to it; the terminal-startup transition is bounded to one alternate.
Recovery is subject to the user's failover setting and is abandoned if the
action changes or its deadline expires.

## Reproducing the regression

On a development host with FFmpeg, OpenSSL, Chromium, Playwright and aiohttp,
build the web workspace and run:

```sh
pnpm -F web build
python -B .github/scripts/test-venaryo-browser-startup.py --ranked-startup
```

The scenario uses synthetic MP4 media on a temporary HTTPS origin and an actual
HTTP 503, 404 or 429 response from the leading version. It verifies the playback
report and decoded video frames from the alternate for an episode and a movie, including
when automatic mediated preparation is unavailable, and verifies that a named
version does not silently switch. Each case gets an independent browser context.
Run the script without the option for the existing broader playback regression.

A fixture pass does not establish the availability of any external addon,
authorize access to remote media, or replace acceptance on a deployed instance.
