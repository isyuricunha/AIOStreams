import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import semanticRelease from 'semantic-release';
import { releaseConfig } from './config.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'venaryo-release-smoke-'));
const env = {
  PATH: process.env.PATH,
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Release Fixture',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Release Fixture',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

async function simulate(branch, change, expected, previous) {
  const cwd = mkdtempSync(path.join(dir, 'fixture-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'Venaryo');
  git('commit', '--allow-empty', '-qm', 'feat!: inherited baseline');
  git('tag', 'v999.0.0');
  git('tag', 'desktop-nightly');
  git('tag', '2026.12.07.2143-nightly');
  const boundary = git('rev-parse', 'HEAD');
  if (previous) {
    git('commit', '--allow-empty', '-qm', 'feat: previous release contents');
    git('tag', `venaryo-v${previous}`);
  }
  // Keep a legitimate but unrelated branch to exercise the release branch pin.
  git('branch', 'main');
  git('switch', branch);
  git('commit', '--allow-empty', '-qm', change);
  const remote = path.join(cwd, 'remote.git');
  git('clone', '--bare', '-q', cwd, remote);
  git('remote', 'add', 'origin', pathToFileURL(remote).href);

  const opts = releaseConfig();
  assert.deepEqual(opts.branches, ['Venaryo']);
  assert.match(opts.plugins[1][0], /semantic-release\/github/);
  const [module] = opts.plugins[0];
  const before = git('ls-remote', 'origin');
  const result = await semanticRelease(
    {
      ...opts,
      ci: false,
      dryRun: true,
      repositoryUrl: pathToFileURL(remote).href,
      // Deliberately omit the network-writing GitHub publisher in this synthetic
      // repository. The version engine, fork cutoff and notes remain production code.
      plugins: [[module, { forkBoundary: boundary }]],
    },
    { cwd, env }
  );
  assert.equal(git('ls-remote', 'origin'), before);
  if (expected) {
    assert.equal(result.nextRelease.gitTag, `venaryo-v${expected}`);
    assert.equal(result.nextRelease.gitHead, git('rev-parse', 'HEAD'));
    assert.match(result.nextRelease.notes, /current Venaryo/);
    assert.doesNotMatch(
      result.nextRelease.notes,
      /inherited baseline|v999\.0\.0/
    );
  } else {
    assert.equal(result, false);
  }
  console.log(
    `PASS ${branch} ${previous || 'bootstrap'}: ${expected || 'no release'}`
  );
}

try {
  mkdirSync(dir, { recursive: true });
  await simulate('Venaryo', 'feat: current Venaryo feature', '1.0.0');
  await simulate('Venaryo', 'fix: current Venaryo fix', '1.0.1', '1.0.0');
  await simulate('Venaryo', 'feat: current Venaryo feature', '1.1.0', '1.0.0');
  await simulate(
    'Venaryo',
    'feat!: current Venaryo breaking change',
    '2.0.0',
    '1.0.0'
  );
  await simulate('Venaryo', 'chore: housekeeping only', false, '1.0.0');
  await simulate('main', 'feat: current Venaryo feature', false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
