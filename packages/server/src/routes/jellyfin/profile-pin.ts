import type { Request, Response } from 'express';
import {
  config,
  decryptString,
  extractAuth,
  isOwner,
  isProfileLockHash,
  PROFILE_PIN_PATTERN,
  readToken,
  UserRepository,
  type Profile,
} from '@aiostreams/core';
import {
  lockTag,
  userUnlocks,
  type JellyfinRequestContext,
} from './context.js';

export const selfPinMinimum = (profile: Profile): 4 | 6 =>
  !isOwner(profile) && config.jellyfin.pinSignIn ? 6 : 4;

/** Changes a person's existing PIN, not a reset or administrator route. */
export async function changeOwnPin(
  req: Request,
  res: Response,
  ctx: JellyfinRequestContext
) {
  res.set('Cache-Control', 'no-store');
  const { token } = extractAuth({ header: (name) => req.get(name), query: {} });
  const claims = token && readToken(token);
  const profile = ctx.profile;
  if (
    !claims ||
    claims.a ||
    ctx.apiKey ||
    token !== ctx.token ||
    claims.u !== ctx.uuid ||
    (claims.k ?? '') !== profile.id ||
    !profile.lock ||
    !isProfileLockHash(profile.lock) ||
    claims.l !== lockTag(profile) ||
    (req.jfMount?.profile && req.jfMount.profile !== profile.id)
  ) {
    res.status(403).json({ Message: 'Personal profile session required' });
    return;
  }
  const body = req.body;
  if (
    !req.is('application/json') ||
    Object.keys(req.query).length ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join(',') !== 'confirmPin,currentPin,newPin' ||
    typeof body.currentPin !== 'string' ||
    !PROFILE_PIN_PATTERN.test(body.currentPin) ||
    typeof body.newPin !== 'string' ||
    !PROFILE_PIN_PATTERN.test(body.newPin) ||
    body.newPin.length < selfPinMinimum(profile) ||
    body.newPin !== body.confirmPin ||
    body.newPin === body.currentPin
  ) {
    res.status(400).json({ Message: 'Invalid PIN change' });
    return;
  }
  if (!(await userUnlocks(ctx.uuid, profile, body.currentPin))) {
    res.status(403).json({ Message: 'PIN change not authorized' });
    return;
  }
  const password = decryptString(claims.p);
  if (!password.success || !password.data) {
    res.status(403).json({ Message: 'PIN change not authorized' });
    return;
  }
  const changed = await UserRepository.replaceProfilePin(
    ctx.uuid,
    password.data,
    profile.id,
    profile.lock,
    body.newPin
  );
  if (!changed) {
    res
      .status(409)
      .json({ Message: 'Configuration changed. Sign in again and retry.' });
    return;
  }
  res.status(204).end();
}
