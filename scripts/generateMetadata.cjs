const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { version, description } = require('../package.json');

const root = path.resolve(__dirname, '..');
const arg = (name) =>
  process.argv
    .find((v) => v.startsWith('--' + name + '='))
    ?.split('=')
    .slice(1)
    .join('=');
const git = (...args) => {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
};
const sha = git('rev-parse', '--verify', 'HEAD');
const asserted = arg('commit');
if (
  asserted &&
  (!/^[a-f0-9]{7,40}$/.test(asserted) || !sha.startsWith(asserted))
) {
  throw new Error('Build commit does not match the checkout.');
}
const numeric = '(?:0|[1-9][0-9]*)';
const releaseTag = new RegExp(
  '^venaryo-v(' +
    [numeric, numeric, numeric].join('\\.') +
    ')(?:-rc\\.([1-9][0-9]{0,5}))?$'
);
const ref = arg('ref')?.replace(/^refs\/tags\//, '');
const tags = sha
  ? git('tag', '--points-at', sha, '--list', 'venaryo-v*')
      .split('\n')
      .filter((t) => releaseTag.exec(t)?.[1] === version)
  : [];
const stable = tags.find((t) => !releaseTag.exec(t)[2]);
const candidate = tags
  .filter((t) => releaseTag.exec(t)[2])
  .sort(
    (a, b) => Number(releaseTag.exec(b)[2]) - Number(releaseTag.exec(a)[2])
  )[0];
if (ref?.startsWith('venaryo-v') && !tags.includes(ref)) {
  throw new Error(
    'Release tag does not match both the checkout and the package version.'
  );
}
const tag = ref?.startsWith('venaryo-v')
  ? ref
  : stable || candidate || 'unreleased';
const match = releaseTag.exec(tag);
const channel = match && !match[2] ? 'stable' : 'dev';
if (arg('channel') && arg('channel') !== channel) {
  throw new Error('Requested channel does not match the Venaryo release tag.');
}
const commitTime = git('show', '-s', '--format=%cI', 'HEAD');
const epoch = process.env.SOURCE_DATE_EPOCH;
if (epoch !== undefined && !/^\d+$/.test(epoch))
  throw new Error('Invalid SOURCE_DATE_EPOCH.');
const metadata = {
  version: match ? tag.slice('venaryo-v'.length) : version,
  description,
  tag,
  channel,
  commitHash: sha.slice(0, 8) || 'unknown',
  buildTime:
    epoch !== undefined
      ? new Date(Number(epoch) * 1000).toISOString()
      : commitTime || 'unknown',
  commitTime: commitTime || 'unknown',
};
const dir = path.join(root, 'resources');
mkdirSync(dir, { recursive: true });
writeFileSync(
  path.join(dir, 'metadata.json'),
  JSON.stringify(metadata, null, 2) + '\n'
);
console.log('Generated Venaryo metadata:', metadata.tag, metadata.commitHash);
