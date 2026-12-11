import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
it('validates the planner against the real native catalog predicates', async () => {
  const { stdout } = await exec(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-force-exit',
      fileURLToPath(
        new URL('../../../test/fixtures/cache-warm-plan.ts', import.meta.url)
      ),
    ],
    {
      env: {
        ...process.env,
        BASE_URL: 'http://127.0.0.1:3000',
        SECRET_KEY: '0'.repeat(64),
        REDIS_URI: '',
      },
      timeout: 20000,
    }
  );
  expect(stdout).toContain('fail 0');
}, 25000);

it('runs the native scheduled warmer against a real HTTP addon and isolated database', async () => {
  const { stdout } = await exec(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('../../../test/fixtures/cache-warm.mjs', import.meta.url)
      ),
    ],
    { timeout: 25000 }
  );
  expect(stdout).toContain('cache warm integration passed');
}, 30000);
