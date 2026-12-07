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
COAUTHOR = "Co-authored-by: Ella Mizuki <ella@yuricunha.com>"
AUTHORIZED = "Yuri <isyuricunha@duck.com>"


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
        gh.write_text("""#!/bin/sh
[ "$1" = api ] && [ "$2" = --method ] && [ "$3" = GET ] &&
  [ "$4" = repositories/1486835197/pulls ] &&
  [ "$5" = -f ] && [ "$6" = base=Venaryo ] || exit 42
printf "%s" "$EXISTING_PR"
""")
        gh.chmod(0o755)
        self.output = self.root / "out"
        self.env = {**os.environ, "PATH": str(tools) + ":" + os.environ["PATH"], "EXISTING_PR": "",
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_ALLOW_PROTOCOL": "file",
                    "GITHUB_OUTPUT": str(self.output), "GITHUB_REPOSITORY": "isyuricunha/Venaryo",
                    "GITHUB_REPOSITORY_ID": "1486835197", "GITHUB_REPOSITORY_OWNER": "isyuricunha",
                    "GITHUB_REF": "refs/heads/Venaryo", "NEXT_TAG": "v1.2.6"}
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

    def git(self, *args, extra_env=None):
        return subprocess.check_output(["git", *args], cwd=self.repo, env={**self.env, **(extra_env or {})},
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
        self.assertEqual(self.git("show", "-s", "--format=%an <%ae>", head), AUTHORIZED)
        self.assertEqual(self.git("show", "-s", "--format=%cn <%ce>", head), AUTHORIZED)
        self.assertEqual(self.git("show", "-s", "--format=%(trailers:only)", head), COAUTHOR)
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

    def test_proposal_can_resume_after_the_repository_rename(self):
        self.env["GITHUB_REPOSITORY"] = "isyuricunha/AIOStreams"
        result = self.run_writer()
        self.assertEqual(result.returncode, 0, result.stderr)
        head = self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL)
        self.git("switch", "-q", "--detach", self.base)
        self.candidate()
        self.env["GITHUB_REPOSITORY"] = "isyuricunha/Venaryo"
        result = self.run_writer()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), head)

    def test_wrong_repository_owner_or_branch_cannot_propose(self):
        cases = {
            "GITHUB_REPOSITORY_ID": "12345",
            "GITHUB_REPOSITORY_OWNER": "other-account",
            "GITHUB_REF": "refs/heads/main",
        }
        for key, invalid in cases.items():
            with self.subTest(key=key):
                before = self.env[key]
                try:
                    self.env[key] = invalid
                    result = self.run_writer()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("authorized Venaryo repository and branch", result.stderr)
                    self.assertFalse(self.output.exists())
                    self.assertEqual(self.git("--git-dir", str(self.origin), "for-each-ref", "--format=%(refname)"), "refs/heads/Venaryo")
                finally:
                    self.env[key] = before

    def test_preexisting_different_branch_fails_closed(self):
        self.git("push", "-q", "origin", "HEAD:" + PROPOSAL)
        self.assertNotEqual(self.run_writer().returncode, 0)
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), self.base)
        self.assertFalse(self.output.exists())

    def seed_proposal(self, trailers=(COAUTHOR,), **overrides):
        self.git("add", FILES[0])
        tree = self.git("write-tree")
        self.git("restore", "--staged", FILES[0])
        env = {"GIT_AUTHOR_NAME": "Yuri", "GIT_AUTHOR_EMAIL": "isyuricunha@duck.com",
               "GIT_COMMITTER_NAME": "Yuri", "GIT_COMMITTER_EMAIL": "isyuricunha@duck.com",
               "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
               **overrides}
        message = "build(engine): pin official v1.2.6"
        if trailers:
            message += "\n\n" + "\n".join(trailers)
        head = self.git("commit-tree", tree, "-p", self.base, "-m", message, extra_env=env)
        self.git("push", "-q", "origin", head + ":" + PROPOSAL)
        return head

    def test_recover_matching_candidate_with_correct_identity(self):
        head = self.seed_proposal()
        result = self.run_writer()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.git("rev-parse", "HEAD"), head)
        self.assertEqual(self.output.read_text(), "name=maintenance/engine-v1.2.6\n")
        self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), head)

    def test_matching_tree_and_parent_do_not_bypass_identity_verification(self):
        cases = {
            "author name": {"GIT_AUTHOR_NAME": "Unrelated"},
            "author email": {"GIT_AUTHOR_EMAIL": "other@example.invalid"},
            "committer name": {"GIT_COMMITTER_NAME": "Unrelated"},
            "committer email": {"GIT_COMMITTER_EMAIL": "other@example.invalid"},
            "missing trailer": {"trailers": ()},
            "wrong trailer": {"trailers": ("Co-authored-by: Other <other@example.invalid>",)},
            "duplicate trailer": {"trailers": (COAUTHOR, COAUTHOR)},
            "extra co-author": {"trailers": (COAUTHOR, "Co-Authored-By: Other <other@example.invalid>")},
        }
        for label, overrides in cases.items():
            with self.subTest(label=label):
                head = self.seed_proposal(**overrides)
                result = self.run_writer()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("unexpected author, committer, or co-author metadata", result.stderr)
                self.assertFalse(self.output.exists())
                self.assertEqual(self.git("--git-dir", str(self.origin), "rev-parse", PROPOSAL), head)
                self.git("switch", "-q", "--detach", self.base)
                self.git("--git-dir", str(self.origin), "update-ref", "-d", PROPOSAL)
                self.candidate()

    def test_unexpected_staged_files_fail_closed(self):
        (self.repo / "unknown").write_text("unrelated\n")
        self.git("add", "unknown")
        self.assertNotEqual(self.run_writer().returncode, 0)
        self.assertFalse(self.output.exists())
