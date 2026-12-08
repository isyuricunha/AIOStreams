import { createHash } from 'node:crypto';
import { Router, type Request } from 'express';
import {
  config as appConfig,
  decodeSignedPayload,
  extractAuth,
  DirectMediaSessionRepository,
  UserRepository,
} from '@aiostreams/core';
import {
  privateAsset,
  privateMediaActor,
  workerScheme,
  lifetime,
  type PrivateMediaActor,
  type WorkerGrant,
} from './venaryo-private-media-grants.js';
import { venaryoFreshContext } from './context.js';

function actorActive(actor: PrivateMediaActor): Promise<boolean> {
  return Promise.all([
    DirectMediaSessionRepository.isActive(actor.session),
    UserRepository.isAuthorizationRevisionCurrent(
      actor.uuid,
      actor.profileId,
      actor.revision
    ),
  ]).then(([active, current]) => active && current);
}

// Cache only the successfully established identity, never the authorization
// decision. Every asset still checks session and profile against durable state.
const nativeWitnesses = new Map<
  string,
  { actor: PrivateMediaActor; until: number }
>();
const witnessLifetimeMs = 60_000;
async function nativeActor(req: Request) {
  const { token } = extractAuth({ header: (h) => req.get(h), query: {} });
  if (!token || token.length > 8192) return undefined;
  const key = createHash('sha256').update(token).digest('hex');
  const cached = nativeWitnesses.get(key);
  if (cached && cached.until > Date.now()) return cached.actor;
  const accepted = await venaryoFreshContext(req, false, 'native-media');
  const actor =
    accepted && privateMediaActor(accepted.owner, accepted.revision);
  if (actor) {
    if (!(await DirectMediaSessionRepository.renew(actor.session)))
      return undefined;
    if (nativeWitnesses.size >= 128) {
      const first = nativeWitnesses.keys().next();
      if (!first.done) nativeWitnesses.delete(first.value);
    }
    nativeWitnesses.set(key, { actor, until: Date.now() + witnessLifetimeMs });
  }
  return actor;
}

/** This is the URI supplied by Caddy's forward_auth, not a user-supplied URL to fetch. */
async function permitted(req: Request, path: string): Promise<boolean> {
  const header = req.get('Authorization');
  if (header?.startsWith(workerScheme)) {
    if (header.length > 4096) return false;
    const grant = decodeSignedPayload<WorkerGrant>(
      header.slice(workerScheme.length)
    );
    if (
      !grant ||
      grant.use !== 'venaryo-private-reader-v1' ||
      grant.path !== path ||
      !Number.isSafeInteger(grant.until) ||
      grant.until <= Date.now() ||
      grant.until > Date.now() + lifetime ||
      typeof grant.uuid !== 'string' ||
      typeof grant.profileId !== 'string' ||
      typeof grant.session !== 'string' ||
      !grant.session ||
      typeof grant.revision !== 'string'
    )
      return false;
    return actorActive(grant);
  }
  // A native player that already authenticates its own server's HTTPS
  // requests may use its usual header. No query, path token, api key, cached
  // context or forwarded client identity is an alternative.
  const actor = await nativeActor(req);
  return !!actor && actorActive(actor);
}

export const privateMediaHeaders: Router = Router();
privateMediaHeaders.get(
  '/Venaryo/DirectMediaAccess',
  async (req, res, next) => {
    if (
      !appConfig.bootstrap.venaryoPrivateMediaHeaders ||
      ![
        'Authorization',
        'X-Emby-Authorization',
        'X-Emby-Token',
        'X-MediaBrowser-Token',
      ].some((h) => !!req.get(h))
    )
      return next();
    const origin = URL.parse(appConfig.bootstrap.baseUrl);
    const path = req.get('X-Forwarded-Uri') ?? '';
    const method = req.get('X-Forwarded-Method');
    res.set('Cache-Control', 'private, no-store');
    // Fail closed on storage errors. Do not pass a request carrying credentials
    // to an error logger, or return the verifier's failure reason.
    try {
      const ok =
        req.baseUrl === '/jellyfin' &&
        !req.originalUrl.includes('?') &&
        req.secure &&
        origin?.protocol === 'https:' &&
        origin.host === req.get('Host') &&
        (method === 'GET' || method === 'HEAD') &&
        privateAsset.test(path) &&
        (!req.get('Origin') || req.get('Origin') === origin.origin) &&
        (await permitted(req, path));
      res.status(ok ? 204 : 401).end();
    } catch {
      res.status(503).end();
    }
  }
);
