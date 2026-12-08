import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { it } from 'vitest';

it('continues a sibling HLS stream after PIN rotation but revokes affected grants', async () => {
  await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('../../../test/fixtures/self-pin-hls.mjs', import.meta.url)
      ),
    ],
    { timeout: 25_000 }
  );
}, 30_000);
