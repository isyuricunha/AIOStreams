#!/usr/bin/env bash
# Exercise real packaged binaries with Ivy Bridge CPUID, not the runner's AVX2 CPU.
set -euo pipefail
emulator=$(command -v qemu-x86_64-static)
image=venaryo-local:check
run() {
  timeout 120 docker run --rm --pull=never --network=none --cap-drop=ALL \
    --security-opt=no-new-privileges --user 65534:65534 \
    --mount "type=bind,src=$emulator,dst=/tmp/qemu,readonly" \
    --entrypoint /tmp/qemu "$image" -cpu IvyBridge "$@"
}
run /usr/local/bin/node -e '
  const load = require("node:module").createRequire("/app/packages/core/package.json");
  const db = new (load("better-sqlite3"))(":memory:");
  if (db.prepare("select 1 as n").get().n !== 1) process.exit(1);
  db.close();'
run /usr/local/bin/aiostreams-engine --help >/dev/null
run /usr/bin/ffprobe -v error -f lavfi -i 'color=s=64x64:d=0.25' -show_entries stream=codec_name
run /usr/bin/ffmpeg -nostdin -v error -xerror \
  -f lavfi -i 'testsrc2=size=64x64:rate=8' -f lavfi -i 'sine=sample_rate=44100' \
  -t 0.25 -c:v libx264 -threads:v 1 -c:a aac -threads:a 1 -f null -
