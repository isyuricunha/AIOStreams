import copy
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import engine_pins as engine


def release(tag):
    return {"tag_name": tag, "prerelease": False, "draft": False, "assets": [
        {"name": f"aiostreams-engine-linux-{arch}.tar.gz", "digest": "sha256:" + "a" * 64}
        for arch in engine.ARCHES
    ]}


class EnginePinsTest(unittest.TestCase):
    def test_stable_semver_and_assets_only(self):
        self.assertGreater(engine.version("v1.10.0"), engine.version("v1.9.99"))
        for tag in ["v01.2.3", "v1.2.3-rc.1", "v1.2.3+local", "v1.2.3\n", "main", "; id"]:
            with self.assertRaises(ValueError):
                engine.version(tag)
        meta = release("v1.0.0")
        self.assertEqual(len(engine.asset_digests(meta)), 2)
        for key in ("draft", "prerelease"):
            with self.assertRaises(ValueError):
                engine.asset_digests({**meta, key: True})
        for bad_assets in [meta["assets"][:1], meta["assets"] * 2,
                           [*meta["assets"][:1], {**meta["assets"][1], "digest": "sha256:bad"}]]:
            with self.assertRaises(ValueError):
                engine.asset_digests({**meta, "assets": bad_assets})

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path.cwd()
        self.addCleanup(os.chdir, root)
        for path in [Path("Dockerfile"), engine.PINS, *engine.MANIFESTS, *engine.LOCKS]:
            dst = Path(self.temp.name, path)
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes((root / path).read_bytes())
        os.chdir(self.temp.name)
        subprocess.run(["git", "init", "-q"], check=True)
        subprocess.run(["git", "add", "."], check=True)

    def test_rejects_an_untracked_pin_contract_not_partial_upgrade(self):
        pins = engine.check()
        for tag in [pins["ENGINE_TAG"], "v0.0.0"]:
            with self.assertRaises(ValueError), patch.object(engine, "get_release", side_effect=AssertionError):
                engine.update(tag)
        p = Path("another/Cargo.toml")
        p.parent.mkdir()
        p.write_text(f'engine = {{ git = "{engine.UPSTREAM}", branch = "main" }}\n')
        subprocess.run(["git", "add", str(p)], check=True)
        with self.assertRaisesRegex(ValueError, "unmanaged"):
            engine.check()

    def test_same_release_is_idempotent_unless_its_content_changed(self):
        pins = engine.check()
        meta = release(pins["ENGINE_TAG"])
        for item, field in zip(meta["assets"], engine.FIELDS[2:]):
            item["digest"] = "sha256:" + pins[field]
        with patch.object(engine, "tag_commit", return_value=pins["ENGINE_COMMIT"]):
            self.assertIsNone(engine.latest(pins, meta))
        with patch.object(engine, "tag_commit", return_value="f" * 40):
            with self.assertRaisesRegex(ValueError, "moved"):
                engine.latest(pins, meta)
        meta["assets"][0]["digest"] = "sha256:" + "c" * 64
        with self.assertRaisesRegex(ValueError, "digest changed"):
            engine.latest(pins, meta)

    def test_edit_all_pins_and_reject_stale_locks(self):
        pins = engine.check()
        old = pins["ENGINE_TAG"]
        major = engine.version(old)[0]
        new = f"v{major + 1}.0.0"
        meta = release(new)
        original_run = subprocess.run
        with patch.object(engine, "get_release", return_value=meta), \
             patch.object(engine, "tag_commit", return_value="b" * 40), \
             patch.object(engine.subprocess, "run", wraps=subprocess.run) as real_run:
            # Skip the resolver in this negative test, never in production.
            real_run.side_effect = lambda args, **kwargs: (
                None if args[0] == "cargo" else original_run(args, **kwargs))
            with self.assertRaisesRegex(ValueError, "stale engine lock"):
                engine.update(new)
            cargo = [c.args[0] for c in real_run.call_args_list if c.args[0][0] == "cargo"]
            self.assertEqual(cargo, [["cargo", "fetch", "--manifest-path", str(p)]
                                     for p in engine.WORKSPACES])
        self.assertEqual(engine.read_pins()["ENGINE_TAG"], new)
        for p in engine.MANIFESTS:
            self.assertIn(f'tag = "{new}"', p.read_text())

    def test_moved_tag_or_divergent_arch_digest_is_not_accepted(self):
        p = engine.LOCKS[0]
        pins = engine.check()
        p.write_text(p.read_text().replace(pins["ENGINE_COMMIT"], "e" * 40))
        with self.assertRaisesRegex(ValueError, "stale engine lock"):
            engine.check()
        invalid = copy.copy(pins)
        invalid["ENGINE_LINUX_AMD64_SHA256"] = "$(env)"
        with self.assertRaises(ValueError):
            engine.validate(invalid)


if __name__ == "__main__":
    unittest.main()
