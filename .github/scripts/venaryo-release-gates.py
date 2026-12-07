#!/usr/bin/env python3
"""Read-only evidence gate for GitHub releases and GHCR publication."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlencode

REPOSITORY = 'isyuricunha/Venaryo'
REPOSITORY_ID = 1486835197
BRANCH = 'Venaryo'
REQUIRED = {
    'venaryo-ci.yml': {'validate', 'validate (linux-arm64)', 'quality'},
    'venaryo-container-check.yml': {'Local container (amd64)', 'Local container (arm64)'},
}


class EvidenceUnavailable(ValueError):
    """There is not yet a successful push validation for this commit."""


def api(path):
    output = subprocess.run(['gh', 'api', '--hostname', 'github.com',
                             f'repos/{REPOSITORY}/{path}'], check=True,
                            capture_output=True, text=True, timeout=30)
    return json.loads(output.stdout)


def verify(sha, get=api):
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('A full lowercase commit SHA is required.')
    query = urlencode({'head_sha': sha, 'branch': BRANCH, 'event': 'push', 'per_page': 100})
    for workflow, needed in REQUIRED.items():
        data = get(f'actions/workflows/{workflow}/runs?{query}')
        runs = data['workflow_runs']
        if data['total_count'] != len(runs):
            raise ValueError(f'{workflow}: incomplete run evidence for {sha}')
        if not runs:
            raise EvidenceUnavailable(f'{workflow}: no push run for {sha}')
        # Ignore reruns from other event types, commits and branches. Never use an older green run.
        run = max(runs, key=lambda r: (r['run_number'], r['run_attempt']))
        if (run['head_sha'] != sha or run['head_branch'] != BRANCH or run['event'] != 'push'
                or run['head_repository']['full_name'] != REPOSITORY
                or run['head_repository']['id'] != REPOSITORY_ID):
            raise ValueError(f'{workflow}: run does not belong to the expected push {sha}')
        if run['status'] != 'completed' or run['conclusion'] != 'success':
            raise EvidenceUnavailable(f'{workflow}: latest push run did not pass for {sha}')
        page = get(f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")
        jobs = page['jobs']
        if page['total_count'] != len(jobs):
            raise ValueError(f'{workflow}: incomplete job evidence')
        for name in needed:
            matched = [j for j in jobs if j['name'] == name]
            if (len(matched) != 1 or matched[0]['status'] != 'completed'
                    or matched[0]['conclusion'] != 'success' or matched[0]['head_sha'] != sha):
                raise ValueError(f'{workflow}: missing, skipped or failing job: {name}')
        print(f"{workflow}: {sha} passed run {run['id']} attempt {run['run_attempt']}")


def candidate(event, get=api):
    """Approve only a trusted, current, successfully tested Venaryo push."""
    run = event['workflow_run']
    path = run['path']
    expected_paths = {f'.github/workflows/{workflow}' for workflow in REQUIRED}
    if (event['action'] != 'completed' or path not in expected_paths
            or event['repository']['full_name'] != REPOSITORY
            or event['repository']['id'] != REPOSITORY_ID
            or run['head_repository']['full_name'] != REPOSITORY
            or run['head_repository']['id'] != REPOSITORY_ID
            or run['event'] != 'push' or run['head_branch'] != BRANCH
            or run['conclusion'] != 'success' or run['status'] != 'completed'):
        raise ValueError('Untrusted release trigger.')
    sha = run['head_sha']
    if get(f'git/ref/heads/{BRANCH}')['object']['sha'] != sha:
        print('Skipping a superseded Venaryo push.')
        return None
    try:
        verify(sha, get)
    except EvidenceUnavailable as exc:
        # A second workflow completion will evaluate the same SHA. A missing or
        # unsuccessful sibling check never becomes authorization to publish.
        print(f'Not eligible to release: {exc}')
        return None
    # Ensure the triggering workflow attempt itself is still authoritative. A
    # stale success may have been superseded while this workflow was queued.
    current = get(f"actions/runs/{int(run['id'])}")
    if (current['run_attempt'] != run['run_attempt'] or current['status'] != 'completed'
            or current['conclusion'] != 'success' or current['head_sha'] != sha):
        print('Skipping a superseded workflow attempt.')
        return None
    if get(f'git/ref/heads/{BRANCH}')['object']['sha'] != sha:
        print('Skipping a superseded Venaryo push.')
        return None
    return sha


def assert_candidate(event, expected, get=api):
    if not re.fullmatch('[0-9a-f]{40}', expected) or candidate(event, get) != expected:
        raise ValueError('The exact Semantic Release candidate is no longer eligible.')
    return expected


def run(args, env, get=api):
    # Make the case-sensitive check before executing either mode or any API
    # requests. The direct SHA path is also used in manual GHCR recovery.
    if (env.get('GITHUB_REPOSITORY') != REPOSITORY
            or env.get('GITHUB_REPOSITORY_ID') != str(REPOSITORY_ID)
            or env.get('GITHUB_REF') != f'refs/heads/{BRANCH}'):
        raise ValueError('Untrusted Venaryo repository or branch.')
    event_name = env.get('GITHUB_EVENT_NAME')
    if args[0] in {'--from-workflow-run', '--require-workflow-run-sha'}:
        if event_name != 'workflow_run':
            raise ValueError('Untrusted release event.')
        event = json.loads(Path(env['GITHUB_EVENT_PATH']).read_text())
        if args[0] == '--require-workflow-run-sha':
            assert_candidate(event, args[1], get)
        elif sha := candidate(event, get):
            with Path(env['GITHUB_OUTPUT']).open('a') as output:
                print(f'sha={sha}', file=output)
    else:
        # Reusable GHCR jobs inherit the workflow_run context of their caller.
        # A manual recovery must start with workflow_dispatch on Venaryo.
        if event_name not in {'workflow_run', 'workflow_dispatch'}:
            raise ValueError('Untrusted container distribution event.')
        verify(args[0], get)


if __name__ == '__main__':
    try:
        run(sys.argv[1:], os.environ)
    except (ValueError, IndexError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        sys.exit(f'Release gate blocked: {exc}')
