# Venaryo documentation

Start with the [project README](../../README.md), [self-hosting guide](content/docs/getting-started/deployment.mdx), or [playback architecture](architecture/venaryo-playback.md). The MDX reference includes inherited AIOStreams guides and historical changelogs. An upstream service, client download, or historical release mentioned there is not a Venaryo publication.

From the workspace root, install frozen dependencies with the pinned pnpm, then run `pnpm -F docs dev` to preview locally or `pnpm -F docs build` to produce a static export in `packages/docs/out/`. The documentation workflow validates the build; it does not publish to an upstream domain or deploy a site. Set `VENARYO_DOCS_ORIGIN` to the absolute HTTPS origin you own if building a preview with canonical metadata; the default is localhost.
