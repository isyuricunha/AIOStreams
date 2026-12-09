#!/usr/bin/env python3
"""Exercise Caddy's real proxy trust boundary, using only disposable fixtures.

Run on a Docker host with the named Caddy and Python images already installed.
Never use a live application's credentials, data, or network.
"""
import json
import pathlib
import secrets
import subprocess
import tempfile
import time
import urllib.request

CADDY = "caddy:2.11.9-alpine"
PYTHON = "python:3.13-alpine"

def run(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=30).strip()

def main():
    name = "venaryo-proto-test-" + secrets.token_hex(4)
    containers = []
    network = False
    with tempfile.TemporaryDirectory(prefix=name + "-") as tmp:
        path = pathlib.Path(tmp)
        try:
            for image in (CADDY, PYTHON):
                run("docker", "image", "inspect", image)
            run("docker", "network", "create", name)
            network = True
            gateway = run("docker", "network", "inspect", "--format",
                          "{{(index .IPAM.Config 0).Gateway}}", name)
            server = name + "-echo"
            echo = """from http.server import BaseHTTPRequestHandler,HTTPServer
import json
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  body=json.dumps({"proto":self.headers.get("X-Forwarded-Proto"),"host":self.headers.get("Host")}).encode()
  self.send_response(200)
  self.send_header("Content-Type","application/json")
  self.send_header("Content-Length",str(len(body)))
  self.end_headers()
  self.wfile.write(body)
 def log_message(self,*args): pass
HTTPServer(("0.0.0.0",3000),Handler).serve_forever()
"""
            run("docker", "run", "-d", "--pull=never", "--name", server,
                "--network", name, "--network-alias", "venaryo",
                "--cap-drop=ALL", "--security-opt=no-new-privileges",
                PYTHON, "python", "-u", "-c", echo)
            containers.append(server)
            caddyfile = path / "Caddyfile"
            caddyfile.write_text(f"""{{
    admin off
    auto_https off
    persist_config off
    servers :8081 {{
        trusted_proxies static {gateway}/32
        trusted_proxies_strict
    }}
}}
:8080, :8081 {{
    reverse_proxy venaryo:3000
}}
""")
            proxy = name + "-proxy"
            run("docker", "run", "-d", "--pull=never", "--name", proxy,
                "--network", name, "--network-alias", "gateway",
                "-p", "127.0.0.1::8080", "-p", "127.0.0.1::8081",
                "--mount", f"type=bind,source={caddyfile},target=/etc/caddy/Caddyfile,readonly",
                CADDY)
            containers.append(proxy)
            ports = {
                port: int(run("docker", "port", proxy, str(port) + "/tcp").rsplit(":", 1)[1])
                for port in (8080, 8081)
            }
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            def local(port, proto=None):
                headers = {"Host": "video.example.test"}
                if proto is not None:
                    headers["X-Forwarded-Proto"] = proto
                req = urllib.request.Request(f"http://127.0.0.1:{ports[port]}/", headers=headers)
                with opener.open(req, timeout=3) as reply:
                    return json.load(reply)
            for _ in range(30):
                try:
                    local(8080)
                    break
                except OSError:
                    time.sleep(.2)
            else:
                raise RuntimeError("Caddy fixture not ready")
            assert local(8080, "https") == {"proto": "http", "host": "video.example.test"}
            assert local(8081, "https") == {"proto": "https", "host": "video.example.test"}
            assert local(8081, "http")["proto"] == "http"
            assert local(8081)["proto"] == "http"
            # A different network peer must not acquire trust by supplying the
            # same headers. Both listeners retain Caddy's anti-spoofing rules.
            for port in (8080, 8081):
                result = run("docker", "exec", server, "python", "-c",
                    "import urllib.request,sys; "
                    "req=urllib.request.Request(sys.argv[1],headers="
                    "{'Host':'video.example.test','X-Forwarded-Proto':'https',"
                    "'X-Forwarded-For':'127.0.0.1'}); "
                    "print(urllib.request.urlopen(req,timeout=3).read().decode())",
                    f"http://gateway:{port}/")
                assert json.loads(result) == {"proto": "http", "host": "video.example.test"}
            print("PASS: ordinary HTTP listener discards forged HTTPS metadata.")
            print("PASS: dedicated loopback ingress preserves trusted HTTPS and HTTP.")
            print("PASS: unrelated network peer cannot spoof HTTPS on either listener.")
        finally:
            for container in reversed(containers):
                run("docker", "rm", "-f", container)
            if network:
                run("docker", "network", "rm", name)
            print("Disposable gateway fixtures removed.")

if __name__ == "__main__":
    main()
