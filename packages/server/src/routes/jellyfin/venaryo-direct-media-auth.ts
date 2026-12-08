import { Router, type Request, type Response } from 'express';
import {
  config as appConfig,
  decodeSignedPayload,
  encodeSignedPayload,
  readToken,
  DirectMediaSessionRepository,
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
  session: string;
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
  // A gateway using forward_auth must never allow media just because the
  // matching app setting was omitted. Only POST reports optional support.
  if (!appConfig.bootstrap.venaryoDirectMediaBrowserGateEnabled) {
    finish(res, 401);
    return;
  }
  const grant = decodeSignedPayload<MediaGrant>(readCookie(req, cookie));
  if (
    !grant ||
    grant.purpose !== purpose ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.expiresAt <= Date.now() ||
    typeof grant.uuid !== 'string' ||
    typeof grant.profileId !== 'string' ||
    typeof grant.revision !== 'string' ||
    typeof grant.session !== 'string' ||
    !(await UserRepository.isAuthorizationRevisionCurrent(
      grant.uuid,
      grant.profileId,
      grant.revision
    )) ||
    !(await DirectMediaSessionRepository.isActive(grant.session))
  ) {
    finish(res, 401);
    return;
  }
  finish(res, 204);
});

venaryoDirectMediaAuth.post('/Venaryo/DirectMediaAccess', async (req, res) => {
  if (!appConfig.bootstrap.venaryoDirectMediaBrowserGateEnabled) {
    res.set('Cache-Control', 'private, no-store');
    res.status(404).json({ Code: 'VENARYO_DIRECT_MEDIA_GATE_DISABLED' });
    return;
  }
  const auth =
    sameOriginControl(req) && (await venaryoFreshContext(req, false));
  const session = auth && readToken(auth.owner.token)?.s;
  if (
    !auth ||
    !session ||
    !(await DirectMediaSessionRepository.renew(session))
  ) {
    finish(res, 401);
    return;
  }
  const grant: MediaGrant = {
    purpose,
    session,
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

venaryoDirectMediaAuth.delete(
  '/Venaryo/DirectMediaAccess',
  async (req, res) => {
    if (!sameOriginControl(req)) {
      finish(res, 403);
      return;
    }
    const auth = await venaryoFreshContext(req, false);
    if (auth)
      await DirectMediaSessionRepository.revoke(readToken(auth.owner.token)?.s);
    res.clearCookie(cookie, attributes);
    finish(res, auth ? 204 : 401);
  }
);
