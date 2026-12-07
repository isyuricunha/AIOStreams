import { execFileSync } from 'node:child_process';
import { branch } from './config.mjs';

export function requireFinalEvidence(context, run = execFileSync) {
  const { cwd, env, nextRelease } = context;
  const sha = env.SHA;
  const number = '(0|[1-9][0-9]*)';
  const stable = new RegExp(`^${number}\\.${number}\\.${number}$`);
  if (
    !/^[0-9a-f]{40}$/.test(sha || '') ||
    context.branch?.name !== branch ||
    nextRelease?.gitHead !== sha ||
    !stable.test(nextRelease.version) ||
    nextRelease.gitTag !== `venaryo-v${nextRelease.version}`
  ) {
    throw new Error(
      'Semantic Release candidate does not match the checked Venaryo SHA or stable tag.'
    );
  }

  const options = { cwd, env, encoding: 'utf8', timeout: 240_000 };
  if (
    run('git', ['rev-parse', 'HEAD'], options).trim() !== sha ||
    run('git', ['branch', '--show-current'], options).trim() !== branch
  ) {
    throw new Error('Release checkout changed while generating notes.');
  }

  // This is the final prepare hook. Any non-zero result stops Semantic Release
  // before it creates or pushes a tag. The helper also rechecks the event, both
  // successful push runs, all five jobs and the live branch tip.
  run(
    'python3',
    [
      '-B',
      '.github/scripts/venaryo-release-gates.py',
      '--require-workflow-run-sha',
      sha,
    ],
    { ...options, stdio: 'inherit' }
  );
}

export function prepare(_config, context) {
  requireFinalEvidence(context);
}
