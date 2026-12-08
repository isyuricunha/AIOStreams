import { Router } from 'express';
import {
  extractAuth,
  PARTY_PROTOCOL,
  type PartyRelayInfo,
} from '@aiostreams/core';
import { jellyfinApiRateLimiter } from '../middlewares/ratelimit.js';
import { jellyfinCors } from '../routes/jellyfin/index.js';
import {
  JellyfinConfigBusyError,
  userForToken,
  type TokenUser,
} from '../routes/jellyfin/context.js';
import { listedParties } from './relay.js';
import { relayMode } from './mode.js';

const router: Router = Router();

router.use('/v1', jellyfinCors, jellyfinApiRateLimiter);

router.get('/v1', (_req, res) => {
  const info: PartyRelayInfo = { v: PARTY_PROTOCOL, relay: relayMode() };
  res.json(info);
});

router.get('/v1/parties', async (req, res) => {
  const { token } = extractAuth({
    header: (name) => req.get(name),
    query: req.query as Record<string, unknown>,
  });
  let user: TokenUser | null = null;
  try {
    user = token ? await userForToken(token) : null;
  } catch (error) {
    if (error instanceof JellyfinConfigBusyError) {
      res
        .set('Retry-After', '1')
        .set('Cache-Control', 'no-store')
        .status(503)
        .json({ error: error.message });
      return;
    }
  }
  if (!user) {
    res.status(401).json({ error: 'Sign in to this server first' });
    return;
  }
  res.json({ parties: await listedParties(user) });
});

export default router;
