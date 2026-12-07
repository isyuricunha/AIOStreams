/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAutomaticTerminalFailover } from './automatic-terminal-failover.js';

test('refuses implicit, active, unproven-position or missing automatic authorization', async () => {
  const failed = createAutomaticTerminalFailover();
  const next = async () => {
    assert.fail('No next candidate should be requested');
  };
  const onDecline = () =>
    assert.fail('The normal terminal path still owns errors');
  assert.equal(
    failed.offer({ allowed: false, positionMs: 2200, next, onDecline }),
    false
  );
  assert.equal(
    failed.offer({
      allowed: true,
      positionMs: 2200,
      next: undefined,
      onDecline,
    }),
    false
  );
  assert.equal(
    failed.offer({ allowed: true, positionMs: NaN, next, onDecline }),
    false
  );
  assert.equal(
    failed.offer({ allowed: true, positionMs: -20, next, onDecline }),
    false
  );
  await setImmediate();
});

test('offers one next candidate with the original requested position and coalesces duplicate events', async () => {
  const failed = createAutomaticTerminalFailover();
  const answer = Promise.withResolvers<boolean>();
  const starts: number[] = [];
  const context = {
    allowed: true,
    positionMs: 2200,
    async next(position: number, signal: AbortSignal) {
      assert.equal(signal.aborted, false);
      starts.push(position);
      return answer.promise;
    },
    onDecline: () =>
      assert.fail('Accepted replacement must not show the terminal error'),
  };
  assert.equal(failed.offer(context), true);
  assert.equal(failed.offer(context), true);
  await setImmediate();
  assert.deepEqual(starts, [2200]);
  answer.resolve(true);
  await setImmediate();
  assert.equal(failed.offer(context), true);
  assert.deepEqual(starts, [2200]);
});

test('decline or error restores the native terminal state and does not retry', async () => {
  for (const accepting of [
    async () => false,
    async () => {
      throw new Error('fixture unavailable');
    },
  ]) {
    const failed = createAutomaticTerminalFailover();
    let declines = 0;
    const context = {
      allowed: true,
      positionMs: 0,
      next: accepting,
      onDecline: () => {
        declines++;
      },
    };
    assert.equal(failed.offer(context), true);
    await setImmediate();
    assert.equal(declines, 1);
    assert.equal(failed.offer(context), false);
  }
});

test('expiry or teardown stops the callback and ignores late decisions', async () => {
  for (const cancel of [false, true]) {
    const failed = createAutomaticTerminalFailover(25);
    const cancelled = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<boolean>();
    let declines = 0;
    const context = {
      allowed: true,
      positionMs: 500,
      async next(_at: number, signal: AbortSignal) {
        signal.addEventListener('abort', () => cancelled.resolve(), {
          once: true,
        });
        return answer.promise;
      },
      onDecline: () => {
        declines++;
      },
    };
    assert.equal(failed.offer(context), true);
    await Promise.resolve();
    if (cancel) failed.cancel();
    await cancelled.promise;
    answer.resolve(true);
    await setImmediate();
    assert.equal(declines, cancel ? 0 : 1);
    assert.equal(failed.offer(context), false);
  }
});
