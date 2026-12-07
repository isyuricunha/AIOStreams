#!/usr/bin/env python3
"""Read-only evidence gate for GitHub releases and GHCR publication."""
import json
import os
import re
import subprocess
import sys
from urllib.parse import urlencode

REPOSITORY = 'isyuricunha/AIOStreams'
BRANCH = 'Venaryo'
REQUIRED = {
    'venaryo-ci.yml': {'validate', 'validate (linux-arm64)', 'quality'},
    'venaryo-container-check.yml': {'Local container (amd64)', 'Local container (arm64)'},
}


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
        if not runs or data['total_count'] > len(runs):
            raise ValueError(f'{workflow}: missing or incomplete run evidence for {sha}')
        # Ignore reruns from other event types, commits and branches. Never use an older green run.
        run = max(runs, key=lambda r: (r['run_number'], r['run_attempt']))
        if (run['head_sha'] != sha or run['head_branch'] != BRANCH or run['event'] != 'push'
                or run['head_repository']['full_name'].lower() != REPOSITORY.lower()
                or run['status'] != 'completed' or run['conclusion'] != 'success'):
            raise ValueError(f'{workflow}: latest push run did not pass for {sha}')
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


if __name__ == '__main__':
    if os.environ.get('GITHUB_REPOSITORY', '').lower() != REPOSITORY.lower():
        sys.exit(f'This gate is restricted to {REPOSITORY}.')
    try:
        verify(sys.argv[1])
    except (ValueError, IndexError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        sys.exit(f'Release gate blocked: {exc}')
