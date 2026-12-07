#!/usr/bin/env bash
# Enforce formatting for changed source rather than reformatting the upstream
# tree. Filenames come from Git as NUL-delimited data, never shell code.
set -euo pipefail
base=${FORMAT_BASE:-}
case "$base" in
  '') base=$(git rev-parse --verify --quiet HEAD^ || git hash-object -t tree /dev/null) ;;
  0000000000000000000000000000000000000000) base=$(git hash-object -t tree /dev/null) ;;
  *) [[ $base =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid format base' >&2; exit 1; } ;;
esac
# A missing before-SHA must not silently turn a check into an empty diff.
git cat-file -e "$base^{tree}"
git diff --name-only --diff-filter=ACMRT -z "$base" HEAD -- \
  '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.mts' '*.cts' |
  xargs -0 -r pnpm exec prettier --check --
