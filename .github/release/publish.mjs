// This production entry point is never invoked by local verification.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import semanticRelease from 'semantic-release';
import { branch, releaseConfig, repository } from './config.mjs';

const sha = process.env.SHA;
const output = process.env.GITHUB_OUTPUT;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

if (
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.GITHUB_EVENT_NAME !== 'workflow_run' ||
  process.env.GITHUB_REF !== `refs/heads/${branch}` ||
  process.env.GITHUB_REPOSITORY !== 'isyuricunha/Venaryo' ||
  process.env.GITHUB_REPOSITORY_ID !== '1486835197' ||
  !output ||
  !process.env.GH_TOKEN ||
  !/^[0-9a-f]{40}$/.test(sha || '') ||
  git('rev-parse', 'HEAD') !== sha ||
  git('branch', '--show-current') !== branch ||
  git('remote', 'get-url', 'origin').replace(/\.git$/, '') !==
    repository.replace(/\.git$/, '')
) {
  throw new Error('Not running on the authorized Venaryo release commit.');
}

const result = await semanticRelease({ ...releaseConfig(), dryRun: false });
if (result) {
  const { gitHead, gitTag } = result.nextRelease;
  const number = '(0|[1-9][0-9]*)';
  const stable = new RegExp(`^venaryo-v${number}\\.${number}\\.${number}$`);
  if (gitHead !== sha || !stable.test(gitTag)) {
    throw new Error('Semantic Release returned an inconsistent source or tag.');
  }
  appendFileSync(output, `tag=${gitTag}\n`);
}
