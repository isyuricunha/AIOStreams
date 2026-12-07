#!/usr/bin/env python3
"""Manage the pinned official engine. Only the maintenance workflow contacts upstream."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tomllib
import urllib.request

REPOSITORY = "AIOStreams/engine"
UPSTREAM = f"https://github.com/{REPOSITORY}"
API = f"https://api.github.com/repos/{REPOSITORY}/releases"
PINS = Path("scripts/engine-pins.env")
MANIFESTS = (
    Path("packages/android/natives/rust/Cargo.toml"),
    Path("packages/desktop/core/Cargo.toml"),
)
WORKSPACES = (MANIFESTS[0], Path("packages/desktop/Cargo.toml"))
LOCKS = tuple(p.with_name("Cargo.lock") for p in WORKSPACES)
ARCHES = ("amd64", "arm64")
FIELDS = ("ENGINE_TAG", "ENGINE_COMMIT", *(f"ENGINE_LINUX_{a.upper()}_SHA256" for a in ARCHES))
TAG = r"v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})"
SHA = r"[0-9a-f]{40}"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def version(tag):
    match = re.fullmatch(TAG, tag)
    require(match is not None, "expected a stable vMAJOR.MINOR.PATCH")
    return tuple(map(int, match.groups()))


def validate(pins):
    require(set(pins) == set(FIELDS), "unexpected or missing engine pin")
    version(pins["ENGINE_TAG"])
    require(re.fullmatch(SHA, pins["ENGINE_COMMIT"]), "invalid engine commit")
    for field in FIELDS[2:]:
        require(re.fullmatch("[0-9a-f]{64}", pins[field]), "invalid asset digest")
    return pins


def read_pins():
    lines = PINS.read_text().splitlines()
    pairs = [line.split("=", 1) for line in lines]
    require(len(pairs) == len(FIELDS), "unexpected or duplicated engine pin")
    return validate(dict(pairs))


def replace_once(text, old, new):
    require(text.count(old) == 1, "expected a single exact pin")
    return text.replace(old, new, 1)


def check():
    pins = read_pins()
    tag, sha = pins["ENGINE_TAG"], pins["ENGINE_COMMIT"]
    require(re.findall(r"^ARG ENGINE_VERSION=(.*)$", Path("Dockerfile").read_text(), re.M) == [tag],
            "Docker engine version is inconsistent")
    lock_source = f"git+{UPSTREAM}?tag={tag}#{sha}"
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "*Cargo.toml", "*Cargo.lock"])
    known = set(MANIFESTS + LOCKS)
    for name in tracked.decode().split("\0"):
        path = Path(name)
        if name and path not in known and UPSTREAM in path.read_text():
            raise ValueError(f"unmanaged Cargo reference to the engine: {path}")
    for p in MANIFESTS:
        dep = tomllib.loads(p.read_text())["dependencies"]["host"]
        require(dep == {"git": UPSTREAM, "tag": tag}, f"unexpected engine dependency: {p}")
    for p in LOCKS:
        packages = tomllib.loads(p.read_text())["package"]
        refs = [x for x in packages if x.get("source", "").startswith("git+" + UPSTREAM + "?")
                or x.get("source", "").startswith("git+" + UPSTREAM + "#")]
        require(any(x["name"] == "host" for x in refs)
                and all(x["source"] == lock_source for x in refs), f"stale engine lock: {p}")
    return pins


def get_release(path):
    req = urllib.request.Request(f"{API}/{path}", headers={"Accept": "application/vnd.github+json",
                                                           "User-Agent": "Venaryo-engine-maintenance"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read(4 * 1024 * 1024))


def asset_digests(release):
    require(release.get("draft") is False and release.get("prerelease") is False, "not a stable release")
    out = {}
    for a in ARCHES:
        name = f"aiostreams-engine-linux-{a}.tar.gz"
        matches = [x.get("digest") or "" for x in release["assets"] if x.get("name") == name]
        require(len(matches) == 1 and re.fullmatch(r"sha256:[0-9a-f]{64}", matches[0]),
                f"missing, ambiguous, or unverified asset: {name}")
        out[f"ENGINE_LINUX_{a.upper()}_SHA256"] = matches[0][7:]
    return out


def tag_commit(tag):
    version(tag)
    ref = "refs/tags/" + tag
    txt = subprocess.check_output(["git", "ls-remote", "--exit-code", UPSTREAM + ".git", ref, ref + "^{}"],
                                  text=True, timeout=60)
    refs = {r: s for s, r in (line.split() for line in txt.splitlines())}
    require(ref in refs, "release has no official Git tag")
    return refs.get(ref + "^{}", refs[ref])


def latest(pins, release):
    current = pins["ENGINE_TAG"]
    tag = release["tag_name"]
    digests = asset_digests(release)
    if version(tag) > version(current):
        return tag
    if tag == current:
        require(all(pins[k] == v for k, v in digests.items()), "published digest changed for pinned tag")
        require(tag_commit(tag) == pins["ENGINE_COMMIT"], "upstream moved the pinned tag")
    return None


def update(tag):
    pins = check()
    old = pins["ENGINE_TAG"]
    require(version(tag) > version(old), "refusing downgrade or unchanged version")
    release = get_release("tags/" + tag)
    require(release.get("tag_name") == tag, "tag mismatch")
    new = validate({"ENGINE_TAG": tag, "ENGINE_COMMIT": tag_commit(tag), **asset_digests(release)})
    # Prepare every text edit before writing. Never rewrite Cargo.lock manually.
    files = {p: replace_once(p.read_text(), f'git = "{UPSTREAM}", tag = "{old}"',
                             f'git = "{UPSTREAM}", tag = "{tag}"') for p in MANIFESTS}
    docker = Path("Dockerfile")
    files[docker] = replace_once(docker.read_text(), f"ARG ENGINE_VERSION={old}\n", f"ARG ENGINE_VERSION={tag}\n")
    files[PINS] = "".join(f"{f}={new[f]}\n" for f in FIELDS)
    for path, content in files.items():
        path.write_text(content)
    for path in WORKSPACES:
        subprocess.run(["cargo", "fetch", "--manifest-path", str(path)], check=True, timeout=600)
    check()


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    sub.add_parser("latest")
    sub.add_parser("update").add_argument("tag")
    args = parser.parse_args()
    if args.cmd == "update":
        update(args.tag)
    elif args.cmd == "check":
        print(check()["ENGINE_TAG"])
    else:
        tag = latest(check(), get_release("latest"))
        if tag is not None:
            print(tag)


if __name__ == "__main__":
    main()
