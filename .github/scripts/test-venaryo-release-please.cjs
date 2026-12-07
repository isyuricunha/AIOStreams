// Read-only simulation against the exact library shipped by our pinned action.
// NODE_PATH=/path/to/isolated/node_modules node .github/scripts/test-venaryo-release-please.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Manifest } = require('release-please/build/src/manifest.js');
const config = JSON.parse(fs.readFileSync('release-please-config.json'));
const versionMap = JSON.parse(fs.readFileSync('.release-please-manifest.json'));
const boundary = config['bootstrap-sha'];
const last = 'b'.repeat(40);
const sha = 'd'.repeat(40);
const past = 'e'.repeat(40);
const pkg = JSON.parse(fs.readFileSync('package.json'));
async function simulate(previous, message, expected) {
  const manifests = previous ? { '.': previous } : {};
  const releases = [
    'venaryo-v9.9.0-rc.1',
    'v91.1.0',
    'desktop-nightly',
    '2026.12.07.2143-nightly',
  ];
  if (previous) releases.push('venaryo-v' + previous);
  const github = {
    repository: {
      owner: 'isyuricunha',
      repo: 'AIOStreams',
      defaultBranch: 'Venaryo',
    },
    async getFileJson(file) {
      return file === 'release-please-config.json' ? config : manifests;
    },
    async getFileContentsOnBranch(file) {
      assert.equal(file, 'package.json');
      return {
        parsedContent: JSON.stringify({ ...pkg, version: previous || '0.0.0' }),
      };
    },
    async *releaseIterator() {
      for (const name of releases)
        yield { name, tagName: name, sha: last, notes: '' };
    },
    async *tagIterator() {
      for (const name of releases) yield { name, sha: last };
    },
    async *mergeCommitIterator() {
      for (const [id, text] of [
        [sha, message],
        [last, 'chore(release): publish version'],
        [boundary, 'feat: inherited boundary feature'],
        [past, 'feat: inherited older feature'],
      ]) {
        yield { sha: id, message: text, files: ['packages/web/example'] };
      }
    },
  };
  const manifest = await Manifest.fromManifest(github, 'Venaryo');
  const [candidate, ...rest] = await manifest.buildPullRequests();
  assert.equal(rest.length, 0);
  if (expected === null) {
    assert.equal(candidate, undefined);
    console.log('PASS housekeeping-only history => no release');
    return;
  }
  assert.equal(candidate.version.toString(), expected);
  assert.equal(
    candidate.title.toString(),
    'chore(release): publish Venaryo ' + expected
  );
  assert.equal(
    candidate.headRefName,
    'release-please--branches--Venaryo--components--venaryo'
  );
  assert.deepEqual(candidate.labels, ['venaryo: release pending']);
  const updates = Object.fromEntries(
    candidate.updates.map((u) => [u.path, u.updater])
  );
  assert.equal(
    JSON.parse(updates['package.json'].updateContent(JSON.stringify(pkg)))
      .version,
    expected
  );
  assert.deepEqual(
    JSON.parse(
      updates['.release-please-manifest.json'].updateContent(
        JSON.stringify(manifests)
      )
    ),
    { '.': expected }
  );
  const notes = updates['CHANGELOG.md'].updateContent(
    fs.readFileSync('CHANGELOG.md', 'utf8')
  );
  assert.match(notes, /updated Venaryo behavior/);
  assert.doesNotMatch(notes, /inherited boundary|inherited older|v91\.1/);
  assert.ok(notes.includes(expected));
  // Feed native changelog output into the actual release planner, not a copied parser.
  const body = require('node:child_process').execFileSync(
    'python3',
    [
      '-B',
      '-c',
      'import json, runpy, sys; p=runpy.run_path(".github/scripts/venaryo-release-plan.py"); v=sys.argv[1]; print(p["release_plan"]({"version":v},{".":v},sys.stdin.read(),[],"stable","")[2])',
      expected,
    ],
    { input: notes, encoding: 'utf8' }
  );
  assert.match(body, /updated Venaryo behavior/);
  assert.doesNotMatch(body, /preserved upstream changelog/);
  if (previous)
    assert.ok(
      notes.includes('venaryo-v' + previous + '...venaryo-v' + expected)
    );
  console.log(
    'PASS',
    previous || 'bootstrap',
    message.split('\n')[0],
    '=>',
    expected
  );
}
(async () => {
  assert.equal(require('release-please/package.json').version, '17.6.0');
  // The smoke stays reproducible after a real release: first-release tests explicitly
  // use an empty manifest while respecting the candidate's actual config.
  assert.ok(typeof versionMap === 'object');
  await simulate(null, 'feat: updated Venaryo behavior', '0.1.0');
  await simulate('0.1.0', 'fix: updated Venaryo behavior', '0.1.1');
  await simulate('0.1.0', 'feat: updated Venaryo behavior', '0.2.0');
  await simulate(
    '0.1.0',
    'feat!: updated Venaryo behavior\n\nBREAKING CHANGE: changed response',
    '1.0.0'
  );
  await simulate('0.1.0', 'chore: update housekeeping', null);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
