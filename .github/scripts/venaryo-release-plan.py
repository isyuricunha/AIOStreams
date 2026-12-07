#!/usr/bin/env python3
"""Resolve one reviewed Venaryo release without mutating GitHub or the checkout."""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

REPO = 'isyuricunha/AIOStreams'
BRANCH = 'Venaryo'
HEAD_BRANCH = 'release-please--branches--Venaryo--components--venaryo'
PENDING = 'venaryo: release pending'
DONE = 'venaryo: released'
CORE = r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)'
VERSION_HEADING = re.compile(r'^#{2,3} (?:\[)?v?(' + CORE + r')(?:\]|\s|$)', re.M)


def verified_pr(pulls, sha, version):
    match = [p for p in pulls if p['merge_commit_sha'] == sha and p['merged_at']
             and p['base']['repo']['full_name'].lower() == REPO.lower()
             and p['base']['ref'] == BRANCH
             and p['head']['repo'] and p['head']['repo']['full_name'].lower() == REPO.lower()
             and p['head']['ref'] == HEAD_BRANCH
             and p['title'] == f'chore(release): publish Venaryo {version}'
             and {label['name'] for label in p['labels']} & {PENDING, DONE}]
    if len(match) != 1:
        raise ValueError('This SHA is not the merge of exactly one reviewed Venaryo version PR.')
    return int(match[0]['number'])


def release_plan(package, manifest, changelog, tags, channel, rc):
    version = package['version']
    if not re.fullmatch(CORE, version) or version == '0.0.0' or manifest.get('.') != version:
        raise ValueError('No merged Venaryo release manifest matching the package version.')
    tag = f'venaryo-v{version}'
    if channel == 'rc':
        if not re.fullmatch(r'[1-9][0-9]{0,5}', rc):
            raise ValueError('An RC number (1–999999) is required.')
        if tag in tags:
            raise ValueError('Cannot publish a release candidate after the stable tag.')
        if any(int(m[1]) > int(rc) for old in tags
               if (m := re.fullmatch(re.escape(tag) + r'-rc\.([1-9][0-9]*)', old))):
            raise ValueError('A newer candidate for this version already exists.')
        tag += f'-rc.{rc}'
    elif channel != 'stable' or rc:
        raise ValueError('Choose stable without an RC number, or rc with a number.')
    current = tuple(map(int, version.split('.')))
    if any(tuple(map(int, m[1].split('.'))) > current for t in tags
           if (m := re.fullmatch(r'venaryo-v(' + CORE + r')', t))):
        raise ValueError('A newer stable Venaryo tag already exists.')
    first = VERSION_HEADING.search(changelog)
    if not first or first[1] != version:
        raise ValueError('The first versioned changelog entry does not match the manifest.')
    # Subheadings are normally H3 and may contain arbitrary text. Separate release
    # sections on their version heading, not on a word such as "Features".
    rest = changelog[first.end():]
    start = rest.find('\n')
    if start == -1:
        raise ValueError('Missing release notes.')
    rest = rest[start+1:]
    next_entry = VERSION_HEADING.search(rest)
    notes = (rest[:next_entry.start()] if next_entry else rest).split('<!-- upstream-history -->', 1)[0].strip()
    if not notes:
        raise ValueError('Empty release notes.')
    return version, tag, notes


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--channel', choices=['stable', 'rc'], default='stable')
    p.add_argument('--rc', default='')
    p.add_argument('--source-sha', help='Read version and notes from this exact Git object.')
    p.add_argument('--verify-pr', action='store_true')
    p.add_argument('--notes-file', type=Path)
    p.add_argument('--output', type=Path)
    args = p.parse_args()
    sha = args.source_sha or subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('A full lowercase commit SHA is required.')
    def read(path):
        if args.source_sha:
            return subprocess.check_output(['git', 'show', f'{sha}:{path}'], text=True)
        return Path(path).read_text()
    package = json.loads(read('package.json'))
    manifest = json.loads(read('.release-please-manifest.json'))
    if not args.verify_pr and not manifest and package['version'] == '0.0.0':
        print('No Venaryo release PR has been merged. Use the Prepare operation in Venaryo release.')
        return
    tags = subprocess.check_output(['git', 'tag', '--list', 'venaryo-v*'], text=True).splitlines()
    version, tag, notes = release_plan(package, manifest, read('CHANGELOG.md'),
                                       tags, args.channel, args.rc)
    values = {'version': version, 'tag': tag, 'sha': sha}
    if args.verify_pr:
        if os.environ.get('GITHUB_REPOSITORY', '').lower() != REPO.lower():
            raise ValueError('Unexpected repository.')
        # No cross-repository PRs, title-only approvals, pending PRs or arbitrary SHAs.
        pulls = json.loads(subprocess.check_output(
            ['gh', 'api', '--hostname', 'github.com',
             f'repos/{REPO}/commits/{sha}/pulls?per_page=100'], text=True, timeout=30))
        if len(pulls) >= 100:
            raise ValueError('Cannot establish unique release PR from a truncated response.')
        values['pr'] = verified_pr(pulls, sha, version)
    if args.notes_file:
        args.notes_file.write_text(notes + '\n')
    if args.output:
        with args.output.open('a') as file:
            for k, v in values.items():
                print(f'{k}={v}', file=file)
    print(f'{tag} @ {sha}')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(f'Release blocked: {exc}')
