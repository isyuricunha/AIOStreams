#!/usr/bin/env python3
"""Offline release-gate, notes, PR provenance, metadata and rerun regression tests."""
import copy
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SHA = 'a' * 40
V = '0.1.0'
TAG = 'venaryo-v0.1.0'
NOTES = '# Changelog\n\n## [0.1.0](https://example.org/compare) (2030-01-01)\n\n### Features\n* New player.\n\n## 0.0.9\nPrivate to previous version.'


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f'venaryo-release-{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate, plan = load('gates'), load('plan')


def decide(channel='stable', rc='', tags=(), notes=NOTES, package=V, manifest=V):
    return plan.release_plan({'version': package}, {'.': manifest}, notes, tags, channel, rc)


def pr():
    return dict(merge_commit_sha=SHA, merged_at='2030-01-01T00:00:00Z', number=42,
                base={'repo': {'full_name': gate.REPOSITORY}, 'ref': 'Venaryo'},
                head={'repo': {'full_name': gate.REPOSITORY}, 'ref': plan.HEAD_BRANCH},
                title='chore(release): publish Venaryo 0.1.0', labels=[{'name': plan.PENDING}])


class ReleasePlan(unittest.TestCase):
    def test_stable_release_ignores_upstream_tags_and_old_notes(self):
        self.assertEqual(decide(tags=['v500.1.2', 'desktop-nightly']), (V, TAG, '### Features\n* New player.'))

    def test_prerelease_is_distinct_and_stable_not_required(self):
        self.assertEqual(decide('rc', '2', [TAG + '-rc.1'])[1], TAG + '-rc.2')

    def test_failure_modes(self):
        for args in [dict(channel='rc', rc='1', tags=[TAG]), dict(channel='rc', rc='01'),
                     dict(channel='rc', rc='1', tags=[TAG + '-rc.2']),
                     dict(rc='1'), dict(tags=['venaryo-v1.0.0']), dict(package='0.0.0'),
                     dict(manifest='0.0.1'), dict(package='01.0.0'), dict(notes='no changes'),
                     dict(notes='## 0.1.1 (today)\nchanged'), dict(notes='## 0.1.0\n')]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                decide(**args)

    def test_upstream_archive_link_is_not_a_release_note(self):
        self.assertEqual(decide(notes='## 0.1.0 (today)\nGood.\n<!-- upstream-history -->\nArchived.')[2], 'Good.')

    def test_only_exact_merged_version_pr(self):
        self.assertEqual(plan.verified_pr([pr()], SHA, V), 42)
        for change in [dict(merged_at=None), dict(merge_commit_sha='b' * 40),
                       dict(head={'repo': None, 'ref': plan.HEAD_BRANCH}),
                       dict(head={'repo': {'full_name': 'upstream/other'}, 'ref': plan.HEAD_BRANCH}),
                       dict(base={'repo': {'full_name': gate.REPOSITORY}, 'ref': 'main'}),
                       dict(labels=[]), dict(title='release from upstream')]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                plan.verified_pr([{**pr(), **change}], SHA, V)
        with self.assertRaises(ValueError):
            plan.verified_pr([pr(), pr()], SHA, V)


class Evidence(unittest.TestCase):
    def setUp(self):
        self.data = {}
        for i, (workflow, required) in enumerate(gate.REQUIRED.items(), 10):
            run = dict(head_sha=SHA, head_branch='Venaryo', event='push',
                       head_repository={'full_name': gate.REPOSITORY}, id=i,
                       run_number=5, run_attempt=2, status='completed', conclusion='success')
            jobs = [dict(name=name, head_sha=SHA, conclusion='success', status='completed') for name in required]
            self.data[f'actions/workflows/{workflow}/runs'] = {'total_count': 1, 'workflow_runs': [run]}
            self.data[f'actions/runs/{i}/attempts/2/jobs'] = {'total_count': len(jobs), 'jobs': jobs}

    def check(self, obj):
        calls = []
        def api(path):
            p, q = path.split('?')
            if '/workflows/' in path:
                for evidence in ['head_sha=' + SHA, 'event=push', 'branch=Venaryo']:
                    self.assertIn(evidence, q)
            calls.append(p)
            return obj[p]
        gate.verify(SHA, api)
        return calls

    def test_two_workflows_five_jobs_latest_attempt(self):
        self.assertEqual(len(self.check(self.data)), 4)

    def test_wrong_workflow_evidence(self):
        for field, value in [('event', 'pull_request'), ('head_sha', 'b' * 40),
                             ('head_branch', 'main'), ('head_repository', {'full_name': 'external/repo'}),
                             ('status', 'in_progress'), ('conclusion', 'cancelled')]:
            data = copy.deepcopy(self.data)
            runs = data['actions/workflows/venaryo-ci.yml/runs']['workflow_runs']
            runs[0][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.check(data)

    def test_old_green_run_or_attempt_does_not_override_new_failure(self):
        data = copy.deepcopy(self.data)
        group = data['actions/workflows/venaryo-ci.yml/runs']
        group['workflow_runs'].append({**group['workflow_runs'][0], 'run_number': 6, 'conclusion': 'failure'})
        group['total_count'] = 2
        with self.assertRaises(ValueError):
            self.check(data)

    def test_missing_or_skipped_ci_or_image_architecture_fails(self):
        for run, name in [(10, 'validate (linux-arm64)'), (11, 'Local container (arm64)'), (10, 'quality')]:
            for failure in ['missing', 'skipped', 'sha', 'duplicate']:
                data = copy.deepcopy(self.data)
                group = data[f'actions/runs/{run}/attempts/2/jobs']
                job = next(j for j in group['jobs'] if j['name'] == name)
                if failure == 'missing': group['jobs'].remove(job)
                if failure == 'duplicate': group['jobs'].append(job)
                if failure == 'sha': job['head_sha'] = 'c' * 40
                if failure == 'skipped': job['conclusion'] = 'skipped'
                group['total_count'] = len(group['jobs'])
                with self.subTest(name=name, failure=failure), self.assertRaises(ValueError):
                    self.check(data)


class Metadata(unittest.TestCase):
    def test_exact_git_tags_and_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'scripts').mkdir()
            (root / 'package.json').write_text(json.dumps({'version': V, 'description': 'Fixture'}))
            shutil.copy(ROOT / 'scripts/generateMetadata.cjs', root / 'scripts')
            env = {**os.environ, 'SOURCE_DATE_EPOCH': '123'}
            def cmd(*args, check=True):
                return subprocess.run(args, cwd=root, env=env, capture_output=True, text=True, check=check)
            def generate(*args):
                cmd('node', 'scripts/generateMetadata.cjs', *args)
                return json.loads((root / 'resources/metadata.json').read_text())
            self.assertEqual(generate()['tag'], 'unreleased')
            cmd('git', 'init', '-q')
            cmd('git', 'add', 'package.json')
            cmd('git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            cmd('git', 'tag', 'v99.1.0')
            self.assertEqual(generate()['channel'], 'dev')
            cmd('git', 'tag', TAG + '-rc.1')
            self.assertEqual(generate()['version'], V + '-rc.1')
            cmd('git', 'tag', TAG)
            stable = generate()
            self.assertEqual((stable['tag'], stable['channel']), (TAG, 'stable'))
            self.assertEqual(stable['buildTime'], '1970-01-01T00:02:03.000Z')
            self.assertEqual(generate('--ref=' + TAG + '-rc.1')['tag'], TAG + '-rc.1')
            self.assertNotEqual(cmd('node', 'scripts/generateMetadata.cjs', '--ref=venaryo-v0.2.0', check=False).returncode, 0)
            self.assertNotEqual(cmd('node', 'scripts/generateMetadata.cjs', '--commit=' + SHA, check=False).returncode, 0)
            cmd('git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'ahead')
            self.assertEqual(generate()['tag'], 'unreleased')


if __name__ == '__main__':
    unittest.main()
