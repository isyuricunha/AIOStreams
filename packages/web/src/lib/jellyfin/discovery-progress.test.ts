/* eslint-disable lingui/no-unlocalized-strings -- protocol fixtures */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  readDiscoveryResponse,
  type DiscoveryProgress,
} from './discovery-progress.js';

const result = {
  MediaSources: [{ Id: 'one', Name: 'Vídeo' }],
  PlaySessionId: 'session',
};
const frame = (value: object) => JSON.stringify(value) + '\n';
test('delivers progress before the full reply and handles split UTF-8 frames', async () => {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(
    new ReadableStream({
      start(c) {
        controller = c;
      },
    })
  );
  const observed: DiscoveryProgress[] = [];
  let resolveFirst!: () => void;
  const first = new Promise<void>((r) => {
    resolveFirst = r;
  });
  let finished = false;
  const pending = readDiscoveryResponse(response, (p) => {
    observed.push(p);
    resolveFirst();
  }).then((r) => {
    finished = true;
    return r;
  });
  controller.enqueue(
    encoder.encode(
      frame({ type: 'progress', phase: 'fetching', completed: 0, total: 2 })
    )
  );
  await first;
  assert.equal(finished, false);
  const bytes = encoder.encode(
    frame({ type: 'progress', phase: 'processing', completed: 1, total: 2 }) +
      frame({ type: 'result', data: result })
  );
  for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
  controller.close();
  assert.deepEqual(await pending, result);
  assert.deepEqual(observed, [
    { phase: 'fetching', completed: 0, total: 2 },
    { phase: 'processing', completed: 1, total: 2 },
  ]);
});
test('rejects incomplete, invalid, duplicate and out-of-bounds replies', async () => {
  for (const raw of [
    frame({ type: 'progress', phase: 'fetching', completed: 1, total: 1 }),
    frame({ type: 'progress', phase: 'fetching', completed: 2, total: 1 }),
    frame({ type: 'result', data: { MediaSources: [] } }),
    frame({ type: 'result', data: result }).trimEnd(),
    frame({ type: 'result', data: result }) +
      frame({ type: 'result', data: result }),
    'x'.repeat(16 * 1024 * 1024 + 1),
  ])
    await assert.rejects(readDiscoveryResponse(new Response(raw), () => {}));
});
