import { Router } from 'express';
import { config as appConfig, encodeItemId } from '@aiostreams/core';
import { createTitleLookup, MetadataBusy, titleKey } from './metadata.js';
import { publicTitleCsp, renderTitle, renderUnavailable } from './page.js';

export function titlePageOrigin(base: string | undefined): string | undefined {
  try {
    const url = new URL(base ?? '');
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      return;
    return url.origin;
  } catch {
    return;
  }
}
export function publicTitleOrigin(): string | undefined {
  return titlePageOrigin(appConfig.bootstrap.baseUrl);
}
export function publicTitlesEnabled(): boolean {
  return (
    appConfig.branding.publicTitlePages &&
    appConfig.jellyfin.enabled &&
    !!titlePageOrigin(appConfig.bootstrap.baseUrl)
  );
}
export function createPublicTitleRouter(
  options = {
    enabled: publicTitlesEnabled,
    origin: () => titlePageOrigin(appConfig.bootstrap.baseUrl),
    lookup: createTitleLookup(),
    itemId: encodeItemId,
  }
): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': publicTitleCsp,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY',
    });
    next();
  });
  router.get('/:kind/:id', async (req, res) => {
    const key = titleKey(req.params.kind, req.params.id);
    const origin = options.origin();
    if (!options.enabled() || !key || !origin) {
      res
        .status(404)
        .type('html')
        .send(renderUnavailable('Título indisponível.'));
      return;
    }
    try {
      const title = await options.lookup(key);
      if (!title) {
        res
          .status(404)
          .type('html')
          .send(renderUnavailable('Título indisponível.'));
        return;
      }
      const item = options.itemId({ k: key.kind, t: key.kind, i: key.id });
      res
        .type('html')
        .send(
          renderTitle(title, origin + '/title/' + key.kind + '/' + key.id, item)
        );
    } catch (error) {
      if (error instanceof MetadataBusy) res.set('Retry-After', '5');
      res
        .status(503)
        .type('html')
        .send(renderUnavailable('Informações temporariamente indisponíveis.'));
    }
  });
  router.use((_req, res) => {
    res
      .status(404)
      .type('html')
      .send(renderUnavailable('Título indisponível.'));
  });
  return router;
}
