#!/usr/bin/env python3
"""Exercise the real engine's loopback handshake and ranged-file contract, offline."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import subprocess
import sys
import tempfile
import time


def smoke(command):
    with tempfile.TemporaryDirectory() as directory:
        data = b"Venaryo engine compatibility fixture\n"
        fixture = Path(directory, "sample.bin")
        fixture.write_bytes(data)
        env = {"HOME": directory, "ENGINE_STATE": directory, "PATH": os.defpath}
        proc = subprocess.Popen([*command, "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                cwd=directory, env=env, text=True)
        try:
            token = secrets.token_hex(32)
            proc.stdin.write(token + "\n")
            proc.stdin.flush()
            line = b""
            deadline = time.monotonic() + 20
            with selectors.DefaultSelector() as watcher:
                watcher.register(proc.stdout, selectors.EVENT_READ)
                while b"\n" not in line and len(line) < 128:
                    if not watcher.select(max(0, deadline - time.monotonic())):
                        raise RuntimeError("engine readiness timeout")
                    chunk = os.read(proc.stdout.fileno(), 128 - len(line))
                    if not chunk:
                        break
                    line += chunk
            ready = re.fullmatch(rb"listening 127\.0\.0\.1:(\d+)", line.split(b"\n", 1)[0])
            if not ready:
                raise RuntimeError("engine did not report a loopback listener")

            def request(method, path, body=None, **headers):
                client = http.client.HTTPConnection("127.0.0.1", int(ready[1]), timeout=15)
                try:
                    client.request(method, path, body=body, headers=headers)
                    res = client.getresponse()
                    return res.status, res.read(4096)
                finally:
                    client.close()

            # No torrent, indexer, third-party network, live stream, or real credentials.
            payload = json.dumps({"files": [{"paths": [str(fixture)], "length": len(data)}], "file": 0,
                                  "pieceLength": 16384, "hashes": [hashlib.sha1(data).hexdigest()], "complete": True})
            headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
            code, _ = request("POST", "/files", payload, **{"Content-Type": "application/json"})
            if code not in (401, 403):
                raise RuntimeError(f"unauthenticated request returned {code}")
            code, raw = request("POST", "/files", payload, **headers)
            if not 200 <= code < 300:
                raise RuntimeError(f"registering local sample returned HTTP {code}")
            handle = json.loads(raw)["id"]
            if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", handle):
                raise RuntimeError("unexpected file handle")
            code, got = request("GET", "/files/" + handle, Range="bytes=2-9", **headers)
            if (code, got) != (206, data[2:10]):
                raise RuntimeError(f"range check failed: HTTP {code}, {len(got)} bytes")
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise RuntimeError("engine did not stop on EOF")
        if proc.returncode:
            raise RuntimeError(f"engine exited with status {proc.returncode}")
        print("Engine readiness, bearer auth, exact 206 payload and clean EOF verified.")


if __name__ == "__main__":
    if not sys.argv[1:]:
        sys.exit("usage: test-engine-runtime.py [emulator options ...] /absolute/path/to/engine")
    smoke(sys.argv[1:])
