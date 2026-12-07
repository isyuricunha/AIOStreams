"""Exercise the proposal writer against a disposable bare Git repository, with no network."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("engine-update-branch.sh").resolve()
FILES = ("Dockerfile", "scripts/engine-pins.env", "packages/android/natives/rust/Cargo.toml",
         "packages/android/natives/rust/Cargo.lock", "packages/desktop/core/Cargo.toml", "packages/desktop/Cargo.lock")
PROPOSAL = "refs/heads/maintenance/engine-v1.2.6"


class Proposal(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "checkout"
        self.repo.mkdir()
        self.origin = self.root / "origin.git"
        tools = self.root / "tools"
        tools.mkdir()
        gh = tools / "gh"
        gh.write_text('#!/bin/sh\n[ "$1" = api ] || exit 42\nprintf "%s" "$EXISTING_PR"\n')
        gh.chmod(0o755)
        self.output = self.root / "out"
        self.env = {**os.environ, "PATH": str(tools) + ":" + os.environ["PATH"], "EXISTING_PR": "",
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_ALLOW_PROTOCOL": "file",
                    "GITHUB_OUTPUT": str(self.output), "GITHUB_REPOSITORY": "isyuricunha/AIOStreams", "NEXT_TAG": "v1.2.6"}
        self.git("init", "-q", "--bare", str(self.origin))
        self.git("init", "-q", "-b", "Venaryo")
        self.git("remote", "add", "origin", str(self.origin))
        for name in FILES:
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("old\n")
        self.git("add", "--", *FILES)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base")
        self.git("push", "-q", "origin", "HEAD:refs/heads/Venaryo")
        self.base = self.git("rev-parse", "HEAD")
        self.env["GITHUB_SHA"] = self.base
        self.candidate()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env,
                                       text=True, stderr=subprocess.PIPE).strip()

    def run_writer(self):
        return subprocess.run(["bash", str(SCRIPT)], cwd=self.repo, env=self.env,
                              capture_output=True, text=True, timeout=20)

    def candidate(self):
        (self.repo / FILES[0]).write_text("new\n")

    def test_separate_branch_and_safe_restart(self):
        first = self.run_writer()
        self.assertEqual(first.returncode, 0, first.stderr)
        head = self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL)
        self.assertEqual(self.git("show", "-s", "--format=%an <%ae>", head), "Yuri <isyuricunha@duck.com>")
        self.assertEqual(self.git("show", "-s", "--format=%(trailers:only)", head),
                         "Co-authored-by: Ella Mizuki <ella@yuricunha.com>")
        self.assertEqual(self.output.read_text(), "name=maintenance/engine-v1.2.6\n")
        self.git("switch", "-q", "--detach", self.base)
        self.candidate()
        rerun = self.run_writer()
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), head)
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", "refs/heads/Venaryo"), self.base)

    def test_existing_pr_is_not_touched_even_if_closed(self):
        self.env["EXISTING_PR"] = "71"
        self.assertEqual(self.run_writer().returncode, 0)
        self.assertFalse(self.output.exists())
        self.assertEqual(self.git("--git-dir", str(self.origin), "for-each-ref", "--format=%(refname)"), "refs/heads/Venaryo")

    def test_preexisting_different_branch_fails_closed(self):
        self.git("push", "-q", "origin", "HEAD:" + PROPOSAL)
        self.assertNotEqual(self.run_writer().returncode, 0)
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), self.base)
        self.assertFalse(self.output.exists())

    def test_unexpected_staged_files_fail_closed(self):
        (self.repo / "unknown").write_text("unrelated\n")
        self.git("add", "unknown")
        self.assertNotEqual(self.run_writer().returncode, 0)
        self.assertFalse(self.output.exists())
