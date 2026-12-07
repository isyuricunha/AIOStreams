import { describe, expect, it } from 'vitest';
import {
  VenaryoPlaybackSessions,
  type VenaryoWebEntitlement,
} from './venaryo-sessions.js';

const owner = {
  uuid: 'config-one',
  profile: { id: '' },
  token: 'verified-owner-session',
  apiKey: null,
};
const target = { itemId: 'a1'.repeat(16), sourceId: 'a6'.repeat(16) };

function harness() {
  let now = 10;
  const sessions = new VenaryoPlaybackSessions({
    maxSessions: 2,
    ttlMs: 1000,
    now: () => now,
  });
  return { sessions, setTime: (value: number) => (now = value) };
}

describe('VenaryoPlaybackSessions', () => {
  it('gives a signed-in owner a mount-relative, credential-free grant', () => {
    const { sessions } = harness();
    const grant = sessions.issue(owner, target)!;
    expect(grant.playSessionId).toMatch(/^[0-9a-f]{32}$/);
    expect(grant.manifestPath).toBe(
      `/Videos/${target.itemId}/Venaryo/${target.sourceId}/${grant.playSessionId}/index.m3u8`
    );
    expect(JSON.stringify(grant)).not.toContain(owner.token);
    expect(sessions.permits(owner, grant)).toBe(true);
  });

  it('requires the same verified token, configuration and profile for the exact item and version', () => {
    const { sessions } = harness();
    const grant = sessions.issue(owner, target)!;
    for (const context of [
      undefined,
      { ...owner, token: '' },
      { ...owner, token: 'another-verified-session-of-the-same-owner' },
      { ...owner, uuid: 'config-two' },
      { ...owner, profile: { id: 'another-profile' } },
      { ...owner, apiKey: {} },
    ]) {
      expect(sessions.permits(context, grant)).toBe(false);
      expect(sessions.revoke(context, grant)).toBe(false);
    }
    for (const resource of [
      { ...grant, itemId: 'b2'.repeat(16) },
      { ...grant, sourceId: 'a6' + '9'.repeat(30) },
      { ...grant, playSessionId: '0'.repeat(32) },
    ]) {
      expect(sessions.permits(owner, resource)).toBe(false);
      expect(sessions.revoke(owner, resource)).toBe(false);
    }
    expect(sessions.permits(owner, grant)).toBe(true);
  });

  it('does not issue grants for unauthenticated, API-key, or noncanonical targets', () => {
    const { sessions } = harness();
    expect(sessions.issue(undefined, target)).toBeUndefined();
    expect(sessions.issue({ ...owner, apiKey: {} }, target)).toBeUndefined();
    expect(sessions.issue(owner, { ...target, sourceId: '' })).toBeUndefined();
    expect(
      sessions.issue(owner, { ...target, sourceId: target.itemId })
    ).toBeUndefined();
    expect(
      sessions.issue(owner, { ...target, itemId: target.itemId.toUpperCase() })
    ).toBeUndefined();
  });

  it('refuses admission at capacity and expires grants without refreshing them on read', () => {
    const { sessions, setTime } = harness();
    const first = sessions.issue(owner, target)!;
    setTime(110);
    const second = sessions.issue(owner, target)!;
    expect(sessions.issue(owner, target)).toBeUndefined();
    setTime(1009);
    expect(sessions.permits(owner, first)).toBe(true);
    setTime(1010);
    expect(sessions.issue(owner, target)).toBeDefined();
    expect(sessions.permits(owner, first)).toBe(false);
    expect(sessions.permits(owner, second)).toBe(true);
    setTime(1110);
    expect(sessions.permits(owner, second)).toBe(false);
  });

  it('stopping an older generation cannot revoke a newer one for the same source', () => {
    const { sessions } = harness();
    const first = sessions.issue(owner, target)!;
    const second = sessions.issue(owner, target)!;
    expect(second.playSessionId).not.toBe(first.playSessionId);
    expect(sessions.revoke(owner, first)).toBe(true);
    expect(sessions.revoke(owner, first)).toBe(false);
    expect(sessions.permits(owner, first)).toBe(false);
    expect(sessions.permits(owner, second)).toBe(true);
  });

  it('retires an exact server-side allocation without retaining its bearer', () => {
    const { sessions } = harness();
    const first = sessions.issue(owner, target)!;
    const second = sessions.issue(owner, target)!;
    expect(sessions.issue(owner, target)).toBeUndefined();
    expect(first.retire()).toBe(true);
    const replacement = sessions.issue(owner, target)!;
    expect(first.retire()).toBe(false);
    expect(sessions.permits(owner, replacement)).toBe(true);
    expect(sessions.permits(owner, second)).toBe(true);
    expect(JSON.stringify(first)).not.toContain('retire');
  });

  it('does not carry a grant to another registry or a new process', () => {
    const { sessions } = harness();
    const grant = sessions.issue(owner, target)!;
    expect(harness().sessions.permits(owner, grant)).toBe(false);
  });

  it('refuses limits that would leave session entries unbounded', () => {
    for (const limits of [
      { maxSessions: 0, ttlMs: 1000 },
      { maxSessions: 129, ttlMs: 1000 },
      { maxSessions: 2, ttlMs: Infinity },
      { maxSessions: 2, ttlMs: 1.5 },
    ]) {
      expect(() => new VenaryoPlaybackSessions(limits)).toThrow(RangeError);
    }
  });
});

const webRequest = {
  optedIn: true,
  secure: true,
  fetchSite: 'same-origin',
  serverOrigin: 'https://example.test',
  originHeader: 'https://example.test',
  mountPath: '/jellyfin/p/example1234',
};

function webHarness() {
  let now = 10;
  const sessions = new VenaryoPlaybackSessions({
    maxSessions: 2,
    ttlMs: 600_000,
    now: () => now,
  });
  const viewer = { ...owner, profile: { id: 'viewer' } };
  const grant = sessions.issue(viewer, target, 'v1')!;
  const issue = () => sessions.issueWebAccess(viewer, grant, webRequest, 'v1')!;
  const asset = (name: string, cookieHeader: string) => ({
    ...webRequest,
    method: 'GET',
    asset: name,
    pathname:
      webRequest.mountPath + grant.manifestPath.replace('index.m3u8', name),
    originHeader: undefined,
    cookieHeader,
  });
  return {
    sessions,
    viewer,
    grant,
    issue,
    asset,
    setTime: (value: number) => (now = value),
  };
}

function cookieHeader(setCookie: string): string {
  return setCookie.split(';', 1)[0];
}

describe('VenaryoPlaybackSessions web HLS handoff', () => {
  it('issues a scoped HTTPS HttpOnly cookie only for an explicitly opted-in first-party request', () => {
    const { sessions, viewer, grant, issue } = webHarness();
    for (const request of [
      { ...webRequest, optedIn: false },
      { ...webRequest, fetchSite: undefined },
      { ...webRequest, secure: false },
      { ...webRequest, originHeader: undefined },
      { ...webRequest, originHeader: 'https://elsewhere.example.test' },
      { ...webRequest, mountPath: '/jellyfin/uuid/encrypted-config' },
    ]) {
      expect(
        sessions.issueWebAccess(viewer, grant, request, 'v1')
      ).toBeUndefined();
    }
    expect(
      sessions.issueWebAccess(
        { ...viewer, token: 'another-session' },
        grant,
        webRequest,
        'v1'
      )
    ).toBeUndefined();
    expect(
      sessions.issueWebAccess(viewer, grant, webRequest, '')
    ).toBeUndefined();
    expect(
      sessions.issueWebAccess(viewer, grant, webRequest, 'v2')
    ).toBeUndefined();
    const noRevision = sessions.issue(viewer, target)!;
    expect(
      sessions.issueWebAccess(viewer, noRevision, webRequest, 'v1')
    ).toBeUndefined();
    const { setCookie } = issue();
    expect(setCookie).toBe(
      `${cookieHeader(setCookie)}; Path=${webRequest.mountPath}${grant.manifestPath.replace('index.m3u8', '')}; Max-Age=120; Secure; HttpOnly; SameSite=Strict`
    );
    expect(cookieHeader(setCookie)).toMatch(
      /^__Secure-venaryo-hls=[a-f0-9]{64}$/
    );
    expect(setCookie).not.toContain(viewer.token);
    expect(grant.manifestPath).not.toContain('?');
  });

  it('checks current entitlement for the manifest, initialization file and authorized segment', async () => {
    const { sessions, issue, grant, asset } = webHarness();
    const cookie = cookieHeader(issue().setCookie);
    const verify = (entitlement: VenaryoWebEntitlement) => {
      expect(entitlement).toEqual({
        uuid: owner.uuid,
        profileId: 'viewer',
        revision: 'v1',
      });
      return true;
    };
    for (const name of [
      'index.m3u8',
      'init.mp4',
      'segment-000000.m4s',
      'segment-000000.ts',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        expect(
          await sessions.permitsWebAsset(
            grant,
            { ...asset(name, cookie), method },
            verify
          )
        ).toBe(true);
      }
    }
  });

  it('denies assets outside the HTTPS same-origin grant and denies conflicting authentication', async () => {
    const { sessions, issue, grant, viewer, asset } = webHarness();
    const cookie = cookieHeader(issue().setCookie);
    const request = asset('index.m3u8', cookie);
    for (const unverified of [
      { ...request, cookieHeader: undefined },
      { ...request, cookieHeader: cookie + '; ' + cookie },
      { ...request, fetchSite: 'same-site' },
      { ...request, secure: false },
      { ...request, mountPath: '/jellyfin' },
      { ...request, serverOrigin: 'https://other.example.test' },
      { ...request, pathname: '/jellyfin/index.m3u8' },
      { ...request, method: 'POST' },
      { ...request, headerAuth: null },
      {
        ...request,
        headerAuth: { ...viewer, profile: { id: 'another-viewer' } },
      },
      asset('unrecognized.m3u8', cookie),
    ]) {
      expect(
        await sessions.permitsWebAsset(grant, unverified, () => true)
      ).toBe(false);
    }
    for (const mismatched of [
      { ...grant, itemId: 'b2'.repeat(16) },
      { ...grant, sourceId: 'b2'.repeat(16) },
      { ...grant, playSessionId: '1'.repeat(32) },
    ]) {
      expect(
        await sessions.permitsWebAsset(mismatched, request, () => true)
      ).toBe(false);
    }
    expect(await sessions.permitsWebAsset(grant, request, () => false)).toBe(
      false
    );
    expect(
      await sessions.permitsWebAsset(grant, request, () => {
        throw new Error('Current profile data temporarily unavailable');
      })
    ).toBe(false);
  });

  it('expires an asset lease without renewing it on reads and allows only an owner-authenticated renewal', async () => {
    const { sessions, viewer, grant, issue, asset, setTime } = webHarness();
    const first = cookieHeader(issue().setCookie);
    setTime(120_009);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(true);
    setTime(120_010);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(false);
    expect(
      sessions.issueWebAccess(viewer, grant, webRequest, 'v2')
    ).toBeUndefined();
    const next = cookieHeader(issue().setCookie);
    expect(next).not.toBe(first);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', next),
        () => true
      )
    ).toBe(true);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(false);
  });

  it('does not authorize a request revoked while its current entitlement is being checked', async () => {
    const { sessions, viewer, grant, issue, asset } = webHarness();
    const cookie = cookieHeader(issue().setCookie);
    const check = Promise.withResolvers<boolean>();
    const pending = sessions.permitsWebAsset(
      grant,
      asset('index.m3u8', cookie),
      () => check.promise
    );
    expect(sessions.revoke(viewer, grant)).toBe(true);
    check.resolve(true);
    expect(await pending).toBe(false);
  });

  it('allows only the immediately previous cookie within a bounded refresh overlap', async () => {
    const { sessions, viewer, grant, issue, asset, setTime } = webHarness();
    const first = cookieHeader(issue().setCookie);
    setTime(5000);
    const check = Promise.withResolvers<boolean>();
    const inFlight = sessions.permitsWebAsset(
      grant,
      asset('index.m3u8', first),
      () => check.promise
    );
    const next = cookieHeader(issue().setCookie);
    check.resolve(true);
    expect(await inFlight).toBe(true);
    setTime(14_999);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(true);
    for (const cookie of [first, next]) {
      expect(
        await sessions.permitsWebAsset(
          grant,
          asset('index.m3u8', cookie),
          () => false
        )
      ).toBe(false);
    }
    setTime(15_000);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(false);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', next),
        () => true
      )
    ).toBe(true);
    const newest = cookieHeader(issue().setCookie);
    sessions.revokeViewer(viewer);
    for (const cookie of [next, newest]) {
      expect(
        await sessions.permitsWebAsset(
          grant,
          asset('index.m3u8', cookie),
          () => true
        )
      ).toBe(false);
    }
  });

  it('never extends the original expiry of a cookie or keeps a third generation', async () => {
    const { sessions, grant, issue, asset, setTime } = webHarness();
    const first = cookieHeader(issue().setCookie);
    setTime(120_005);
    const next = cookieHeader(issue().setCookie);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(true);
    setTime(120_010);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', first),
        () => true
      )
    ).toBe(false);
    const newest = cookieHeader(issue().setCookie);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', next),
        () => true
      )
    ).toBe(true);
    void issue();
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', next),
        () => true
      )
    ).toBe(false);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', newest),
        () => true
      )
    ).toBe(true);
  });

  it('revokes a logged-out viewer without touching a different sign-in to the same profile', async () => {
    const { sessions, viewer, grant, issue, asset } = webHarness();
    const cookie = cookieHeader(issue().setCookie);
    const other = { ...viewer, token: 'another-signed-in-token' };
    const otherGrant = sessions.issue(other, target, 'v1')!;
    sessions.revokeViewer({ ...viewer, apiKey: {} });
    expect(sessions.permits(viewer, grant)).toBe(true);
    sessions.revokeViewer(viewer);
    expect(sessions.permits(viewer, grant)).toBe(false);
    expect(sessions.permits(other, otherGrant)).toBe(true);
    expect(
      await sessions.permitsWebAsset(
        grant,
        asset('index.m3u8', cookie),
        () => true
      )
    ).toBe(false);
  });
});
