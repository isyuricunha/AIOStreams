import { Router, type Request } from 'express';
import {
  config as appConfig,
  quickConnectAuthorize,
  quickConnectBySecret,
  quickConnectInitiate,
  profileById,
  type QuickConnectEntry,
} from '@aiostreams/core';
import { jf, jfOptional, lockTag, qs, resolveConfig } from './context.js';

const router: Router = Router({ mergeParams: true });

function toResult(entry: {
  secret: string;
  code: string;
  deviceId: string;
  deviceName: string;
  appName: string;
  appVersion: string;
  dateAdded: string;
  uuid?: string;
}) {
  return {
    Authenticated: !!entry.uuid,
    Secret: entry.secret,
    Code: entry.code,
    DeviceId: entry.deviceId,
    DeviceName: entry.deviceName,
    AppName: entry.appName,
    AppVersion: entry.appVersion,
    DateAdded: entry.dateAdded,
  };
}

router.all('/QuickConnect/Enabled', (_req, res) => {
  res.json(appConfig.jellyfin.enabled === true);
});

const initiate = jfOptional(async (req, res) => {
  const client = req.jfClient ?? {
    name: 'Unknown',
    device: 'Unknown',
    deviceId: 'unknown',
    version: '0',
  };
  res.json(toResult(await quickConnectInitiate(client)));
});
router.get('/QuickConnect/Initiate', initiate);
router.post('/QuickConnect/Initiate', initiate);

/** An approval is valid only for the profile and lock that allowed it. */
export async function resolveQuickConnectApproval(
  entry: QuickConnectEntry,
  mount?: Request['jfMount']
) {
  const { uuid, encryptedPassword, profile, pinTag } = entry;
  if (
    !uuid ||
    !encryptedPassword ||
    profile === undefined ||
    pinTag === undefined ||
    (mount && mount.uuid !== uuid) ||
    (mount?.profile && mount.profile !== profile)
  )
    return null;
  const userData = await resolveConfig(uuid, encryptedPassword);
  const approved = userData && profileById(userData, profile);
  if (!userData || !approved || lockTag(approved) !== pinTag) return null;
  return { uuid, encryptedPassword, userData, profile: approved };
}

router.get(
  '/QuickConnect/Connect',
  jfOptional(async (req, res) => {
    const secret = qs(req, 'secret') ?? '';
    const entry = secret ? await quickConnectBySecret(secret) : undefined;
    if (!entry) {
      res.status(404).json({ Message: 'Unknown secret' });
      return;
    }
    const result = toResult(entry);
    result.Authenticated = !!(await resolveQuickConnectApproval(
      entry,
      req.jfMount
    ));
    res.json(result);
  })
);

/*
 * Approval from a signed-in Jellyfin client, always as itself: it cannot hand a
 * device another profile. The SPA has its own route.
 */
router.post(
  '/QuickConnect/Authorize',
  jf(async (req, res, ctx) => {
    if (ctx.apiKey) {
      res.status(403).json({ Message: 'Personal profile session required' });
      return;
    }
    const code = qs(req, 'code') ?? '';
    const entry = code
      ? await quickConnectAuthorize(code, {
          uuid: ctx.uuid,
          encryptedPassword: ctx.encryptedPassword,
          profile: ctx.profile.id,
          pinTag: lockTag(ctx.profile),
        })
      : null;
    res.json(!!entry);
  })
);

export default router;
