import { Router, type Request, type Response } from 'express';
import {
  config as appConfig,
  decodeSignedPayload,
  encodeSignedPayload,
  UserRepository,
} from '@aiostreams/core';
import { readCookie } from '../../middlewares/auth.js';
import { venaryoFreshContext } from './context.js';

const cookie = '__Secure-venaryo-direct-media';
const purpose = 'venaryo-direct-media';
const ttlMs = 5 * 60 * 1000;
const attributes = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict' as const,
  path: '/af/',
};

interface MediaGrant {
  purpose: typeof purpose;
  uuid: string;
  profileId: string;
  revision: string;
  expiresAt: number;
}

function sameOriginControl(req: Request): boolean {
  const origin = URL.parse(appConfig.bootstrap.baseUrl)?.origin;
  return (
    !!origin &&
    origin.startsWith('https://') &&
    req.secure &&
    `https://${req.get('Host')}` === origin &&
    req.get('Origin') === origin &&
    req.get('Sec-Fetch-Site') === 'same-origin'
  );
}

function finish(res: Response, status: number): void {
  res.set('Cache-Control', 'private, no-store');
  res.status(status).end();
}

// Fixed forward-auth target. Only the cookie scoped to the public media path
// is accepted here; media IDs, query strings, and client-supplied forwarded
// headers never authorize a request.
export const venaryoDirectMediaAuth: Router = Router();
venaryoDirectMediaAuth.get('/Venaryo/DirectMediaAccess', async (req, res) => {
  const grant = decodeSignedPayload<MediaGrant>(readCookie(req, cookie));
  if (
    !grant ||
    grant.purpose !== purpose ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.expiresAt <= Date.now() ||
    typeof grant.uuid !== 'string' ||
    typeof grant.profileId !== 'string' ||
    typeof grant.revision !== 'string' ||
    !(await UserRepository.isAuthorizationRevisionCurrent(
      grant.uuid,
      grant.profileId,
      grant.revision
    ))
  ) {
    finish(res, 401);
    return;
  }
  finish(res, 204);
});

venaryoDirectMediaAuth.post('/Venaryo/DirectMediaAccess', async (req, res) => {
  const auth =
    sameOriginControl(req) && (await venaryoFreshContext(req, false));
  if (!auth) {
    finish(res, 401);
    return;
  }
  const grant: MediaGrant = {
    purpose,
    uuid: auth.owner.uuid,
    profileId: auth.owner.profile.id,
    revision: auth.revision,
    expiresAt: Date.now() + ttlMs,
  };
  res.cookie(cookie, encodeSignedPayload(grant), {
    ...attributes,
    maxAge: ttlMs,
  });
  finish(res, 204);
});

venaryoDirectMediaAuth.delete('/Venaryo/DirectMediaAccess', (req, res) => {
  if (!sameOriginControl(req)) {
    finish(res, 403);
    return;
  }
  res.clearCookie(cookie, attributes);
  finish(res, 204);
});
