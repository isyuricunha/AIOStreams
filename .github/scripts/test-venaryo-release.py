#!/usr/bin/env python3
"""Offline release-trigger, native CI evidence, metadata and rerun regression tests."""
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


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f'venaryo-release-{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load('gates')


class Evidence(unittest.TestCase):
    def setUp(self):
        self.data = {}
        for i, (workflow, required) in enumerate(gate.REQUIRED.items(), 10):
            run = dict(head_sha=SHA, head_branch='Venaryo', event='push',
                       head_repository={'full_name': gate.REPOSITORY, 'id': gate.REPOSITORY_ID}, id=i,
                       run_number=5, run_attempt=2, status='completed', conclusion='success')
            jobs = [dict(name=name, head_sha=SHA, conclusion='success', status='completed') for name in required]
            run['path'] = f'.github/workflows/{workflow}'
            self.data[f'actions/runs/{i}'] = run
            self.data[f'actions/workflows/{workflow}/runs'] = {'total_count': 1, 'workflow_runs': [run]}
            self.data[f'actions/runs/{i}/attempts/2/jobs'] = {'total_count': len(jobs), 'jobs': jobs}

        self.data['git/ref/heads/Venaryo'] = {'object': {'sha': SHA}}

    def event(self, **changes):
        return dict(action='completed', repository={'full_name': gate.REPOSITORY, 'id': gate.REPOSITORY_ID},
                    workflow_run={**self.data['actions/runs/10'], **changes})

    def candidate(self, event):
        return gate.candidate(event, lambda path: self.data[path.split('?')[0]])

    def test_trusted_exact_push_is_releasable(self):
        self.assertEqual(self.candidate(self.event()), SHA)

    def test_main_pr_fork_and_old_canonical_path_cannot_release(self):
        for changes in [dict(event='pull_request'), dict(event='workflow_dispatch'),
                        dict(head_branch='main'), dict(head_branch='venaryo'),
                        dict(head_repository={'full_name': 'another-fork/Venaryo', 'id': 1}),
                        dict(head_repository={'full_name': gate.REPOSITORY, 'id': 1}),
                        dict(path='.github/workflows/untrusted.yml'), dict(conclusion='failure')]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.candidate(self.event(**changes))
        event = {**self.event(), 'repository': {'full_name': 'isyuricunha/AIOStreams', 'id': gate.REPOSITORY_ID}}
        with self.assertRaises(ValueError):
            self.candidate(event)

    def test_superseded_commit_or_workflow_attempt_skips_release(self):
        self.assertIsNone(self.candidate(self.event(run_attempt=1)))
        self.data['git/ref/heads/Venaryo']['object']['sha'] = 'b' * 40
        self.assertIsNone(self.candidate(self.event()))

    def test_final_gate_rejects_a_superseded_tip_failed_check_and_mismatched_sha(self):
        def get(path):
            return self.data[path.split('?')[0]]
        event = self.event()
        self.assertEqual(gate.assert_candidate(event, SHA, get), SHA)
        with self.assertRaisesRegex(ValueError, 'no longer eligible'):
            gate.assert_candidate(event, 'b' * 40, get)
        self.data['git/ref/heads/Venaryo']['object']['sha'] = 'b' * 40
        with self.assertRaisesRegex(ValueError, 'no longer eligible'):
            gate.assert_candidate(event, SHA, get)
        self.data['git/ref/heads/Venaryo']['object']['sha'] = SHA
        self.data['actions/runs/11']['conclusion'] = 'failure'
        with self.assertRaisesRegex(ValueError, 'no longer eligible'):
            gate.assert_candidate(event, SHA, get)

    def test_exact_context_for_automatic_and_manual_container_distribution(self):
        env = {
            'GITHUB_REPOSITORY': gate.REPOSITORY,
            'GITHUB_REPOSITORY_ID': str(gate.REPOSITORY_ID),
            'GITHUB_REF': 'refs/heads/Venaryo',
        }
        calls = []
        def get(path):
            calls.append(path)
            return self.data[path.split('?')[0]]
        for event in ('workflow_run', 'workflow_dispatch'):
            with self.subTest(event=event):
                context = {**env, 'GITHUB_EVENT_NAME': event}
                calls.clear()
                gate.run([SHA], context, get)
                self.assertEqual(len(calls), 4)
                for key, wrong in [
                    ('GITHUB_REF', 'refs/heads/venaryo'),
                    ('GITHUB_REF', 'refs/heads/VENARYO'),
                    ('GITHUB_REF', 'refs/heads/main'),
                    ('GITHUB_REF', 'refs/tags/venaryo-v1.0.0'),
                    ('GITHUB_REPOSITORY', 'isyuricunha/venaryo'),
                    ('GITHUB_REPOSITORY_ID', '123'),
                    ('GITHUB_EVENT_NAME', 'pull_request'),
                ]:
                    calls.clear()
                    with self.subTest(key=key, wrong=wrong), self.assertRaisesRegex(ValueError, 'Untrusted'):
                        gate.run([SHA], {**context, key: wrong}, get)
                    self.assertEqual(calls, [])
        with tempfile.TemporaryDirectory() as tmp:
            event = Path(tmp) / 'event.json'
            event.write_text(json.dumps(self.event()))
            context = {**env, 'GITHUB_EVENT_NAME': 'workflow_run', 'GITHUB_EVENT_PATH': str(event)}
            gate.run(['--require-workflow-run-sha', SHA], context, get)
            calls.clear()
            with self.assertRaisesRegex(ValueError, 'Untrusted'):
                gate.run(['--require-workflow-run-sha', SHA], {**context, 'GITHUB_REF': 'refs/heads/venaryo'}, get)
            self.assertEqual(calls, [])

    def test_first_completion_waits_for_successful_sibling(self):
        sibling = self.data['actions/workflows/venaryo-container-check.yml/runs']
        self.assertEqual(sibling['total_count'], 1)
        for value in ['in_progress', 'queued']:
            sibling['workflow_runs'][0]['status'] = value
            self.assertIsNone(self.candidate(self.event()))
        sibling['workflow_runs'][0]['status'] = 'completed'
        self.assertEqual(self.candidate(self.event()), SHA)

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
            (root / 'package.json').write_text(json.dumps({'version': '0.0.0', 'description': 'Fixture'}))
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
