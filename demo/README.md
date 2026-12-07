# Venaryo screening room

A public, static preview for [Venaryo on GitHub Pages](https://isyuricunha.github.io/Venaryo/). Visitors can choose among three original nine-second silent shorts, play, pause and seek, switch away and resume in the same tab, or explore how a self-hosted server delivers media. The clips play directly from this site. There is no connection to an instance, external catalog, addon, account, or transcoder. No analytics, cookies, or remote assets.

## Preview and test

Serve `demo/public/` with any static HTTP server. For example, from the repository root run `python3 -m http.server --bind 127.0.0.1 --directory demo/public 8080`, then open <http://127.0.0.1:8080/>.

The browser smoke test mounts the artifact at **/Venaryo/** and checks playback, seeking and in-tab resume, source errors and recovery, keyboard controls, narrow and wide layouts, offline assets, and the no-JavaScript fallback. It uses Node.js 24 and an installed Chromium or Google Chrome. Set `DEMO_CHROME` to a browser executable if needed:

```sh
npm ci --prefix demo --ignore-scripts --no-audit --no-fund
npm --prefix demo test
```

The public directory contains only the checked page, styles, script, mark, posters and clips. The three animations are original procedural illustrations rendered by `demo/generate.py`. To rebuild the media, install Python with NumPy and Pillow plus FFmpeg with libx264, then run `python3 demo/generate.py`. Neither build tools nor media generation are required by visitors.

## Publication

In the repository's Pages settings, the source must be **GitHub Actions**. [.github/workflows/venaryo-demo-pages.yml](../.github/workflows/venaryo-demo-pages.yml) validates changes proposed to `Venaryo`; PRs do not upload or deploy anything. In `isyuricunha/Venaryo`, a push touching the demo or workflow on the `Venaryo` branch, or a manual run on that same branch, publishes only the tested `demo/public/` artifact. Before publishing, the workflow checks that the artifact’s commit has the same demo tree and workflow as the current branch tip. A change elsewhere in the repository does not invalidate the artifact. If the demo or workflow changed, use a run from the new revision instead of retrying the old one. Deploys wait in a dedicated queue; validation does not occupy it. Retrying all jobs creates a new artifact for that attempt. Retrying only deployment uses the artifact from the successful validation job. If that artifact has expired, retry all jobs. No tags, releases, images or server deploys are created by this workflow.
