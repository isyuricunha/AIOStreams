import { execFileSync } from 'node:child_process';
import { analyzeCommits as analyze } from '@semantic-release/commit-analyzer';
import { generateNotes as notes } from '@semantic-release/release-notes-generator';

function onlyVenaryo({ forkBoundary }, context) {
  if (!/^[0-9a-f]{40}$/.test(forkBoundary)) {
    throw new Error('Invalid Venaryo release history boundary.');
  }
  const git = (args) =>
    execFileSync('git', args, { cwd: context.cwd, encoding: 'utf8' }).trim();
  git(['merge-base', '--is-ancestor', forkBoundary, 'HEAD']);
  const commits = new Set(
    git(['rev-list', '--ancestry-path', `${forkBoundary}..HEAD`]).split('\n')
  );
  return {
    ...context,
    commits: context.commits.filter(({ hash }) => commits.has(hash)),
  };
}

export async function analyzeCommits(config, context) {
  return analyze(
    { preset: 'conventionalcommits' },
    onlyVenaryo(config, context)
  );
}

export async function generateNotes(config, context) {
  return notes({ preset: 'conventionalcommits' }, onlyVenaryo(config, context));
}
