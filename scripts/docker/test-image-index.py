"""Offline checks for BuildKit-style image indexes (no daemon, remote, or credentials)."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

QUERY = Path(__file__).with_name("verify-platforms.jq")
OCI = "application/vnd.oci.image."
SHA = "1" * 40


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "blobs/sha256").mkdir(parents=True)
        (self.root / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')

    def blob(self, data, media_type):
        raw = data if isinstance(data, bytes) else json.dumps(data, separators=(",", ":")).encode()
        digest = hashlib.sha256(raw).hexdigest()
        (self.root / "blobs/sha256" / digest).write_bytes(raw)
        return {"digest": "sha256:" + digest, "size": len(raw), "mediaType": media_type}

    def image(self, arch):
        config = self.blob({
            "architecture": arch, "os": "linux",
            "rootfs": {"type": "layers", "diff_ids": []},
            "config": {"Labels": {"org.opencontainers.image.revision": SHA}},
        }, OCI + "config.v1+json")
        media_type = OCI + "manifest.v1+json"
        image = self.blob({"schemaVersion": 2, "mediaType": media_type, "config": config, "layers": []}, media_type)
        image["platform"] = {"os": "linux", "architecture": arch}
        ac = self.blob({"architecture": "unknown", "os": "unknown", "rootfs": {"type":"layers", "diff_ids":[]}}, OCI + "config.v1+json")
        att = self.blob({"schemaVersion": 2, "mediaType": media_type, "config": ac, "layers": []}, media_type)
        att.update(platform={"architecture": "unknown", "os":"unknown"}, annotations={
            "vnd.docker.reference.type":"attestation-manifest", "vnd.docker.reference.digest":image["digest"]})
        return [image, att]

    @staticmethod
    def index(children):
        return {"schemaVersion": 2, "mediaType": OCI + "index.v1+json", "manifests": children}

    def validate(self, index, arches):
        return subprocess.run(["jq", "-e", "--argjson", "arches", json.dumps(arches), "-f", str(QUERY)],
                              input=json.dumps(index), text=True, stdout=subprocess.DEVNULL, check=False).returncode

    def test_platforms(self):
        a, b = self.image("amd64"), self.image("arm64")
        arches = ["amd64", "arm64"]
        self.assertEqual(self.validate(self.index(a+b), arches), 0)
        for bad in [a, a+b[:1], a+a, a+b+a[:1]]:
            self.assertNotEqual(self.validate(self.index(bad), arches), 0)
        b[1]["annotations"]["vnd.docker.reference.digest"] = a[0]["digest"]
        self.assertNotEqual(self.validate(self.index(a+b), arches), 0)

    @unittest.skipUnless(shutil.which("skopeo"), "Install skopeo to check the actual OCI archive transport")
    def test_archive_transport(self):
        for arch in ["arm64", "amd64"]:
            index = self.index(self.image(arch))
            inner = self.blob(index, index["mediaType"])
            inner["annotations"] = {"org.opencontainers.image.ref.name":"candidate"}
            (self.root/"index.json").write_text(json.dumps(self.index([inner])))
            with tempfile.TemporaryDirectory() as scratch:
                archive = Path(scratch) / "image.tar"
                with tarfile.open(archive, "w") as image:
                    for member in self.root.iterdir():
                        image.add(member, arcname=member.name)
                source = "oci-archive:" + str(archive)
                raw = subprocess.check_output(["skopeo","inspect","--raw",source])
                self.assertEqual("sha256:" + hashlib.sha256(raw).hexdigest(), inner["digest"])
                self.assertEqual(json.loads(raw), index)
                cfg = json.loads(subprocess.check_output(["skopeo","--override-arch",arch,"--override-os","linux","inspect","--config", source]))
                self.assertEqual(cfg["architecture"], arch)
                self.assertEqual(cfg["config"]["Labels"]["org.opencontainers.image.revision"], SHA)


if __name__ == "__main__":
    unittest.main()
