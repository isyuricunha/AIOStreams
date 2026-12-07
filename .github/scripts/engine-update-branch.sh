#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_REPOSITORY" == isyuricunha/AIOStreams ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$NEXT_TAG" =~ ^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
git diff --cached --quiet
branch="maintenance/engine-$NEXT_TAG"
# A dismissed proposal stays dismissed. Never edit a maintainer's branch.
pr=$(gh api --method GET "repos/$GITHUB_REPOSITORY/pulls" -f base=Venaryo -f head="isyuricunha:$branch" -f state=all -f per_page=1 --jq '.[0].number // empty')
if [[ -n "$pr" ]]; then echo "Already proposed in PR #$pr"; exit 0; fi

base=$(git ls-remote --exit-code origin refs/heads/Venaryo | cut -f1)
[[ "$base" == "$GITHUB_SHA" ]] || { echo "Base moved; rerun against the new head."; exit 1; }
files=(Dockerfile scripts/engine-pins.env packages/android/natives/rust/{Cargo.toml,Cargo.lock} packages/desktop/core/Cargo.toml packages/desktop/Cargo.lock)
git add -- "${files[@]}"
git diff --exit-code
test -z "$(git ls-files --others --exclude-standard)"
git -c user.name=Yuri -c user.email=isyuricunha@duck.com commit \
  -m "build(engine): pin official $NEXT_TAG" -m "Co-authored-by: Ella Mizuki <ella@yuricunha.com>"
# Recover safely if a previous run pushed but the PR creation failed.
ref_status=0
git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null || ref_status=$?
if [[ "$ref_status" == 0 ]]; then
  git fetch --depth=2 origin "refs/heads/$branch"
  test "$(git show -s --format=%P FETCH_HEAD)" = "$base"
  git diff --quiet HEAD FETCH_HEAD
elif [[ "$ref_status" == 2 ]]; then
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin "HEAD:refs/heads/$branch"
else
  echo "Could not verify the update branch." >&2
  exit 1
fi
echo "name=$branch" >> "$GITHUB_OUTPUT"
