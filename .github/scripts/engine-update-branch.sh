#!/usr/bin/env bash
set -euo pipefail
if [[ ${GITHUB_REPOSITORY_ID:-} != 1486835197 ||
      ${GITHUB_REPOSITORY_OWNER:-} != isyuricunha ||
      ${GITHUB_REF:-} != refs/heads/Venaryo ]]; then
  echo 'Engine proposal may run only on the authorized Venaryo repository and branch.' >&2
  exit 1
fi
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$NEXT_TAG" =~ ^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
git diff --cached --quiet
branch="maintenance/engine-$NEXT_TAG"
commit_name=Yuri
commit_email=isyuricunha@duck.com
coauthor='Co-authored-by: Ella Mizuki <ella@yuricunha.com>'

verify_commit_identity() {
  local commit=$1
  local identity="$commit_name <$commit_email>"
  # Read raw (non-mailmapped) identities and the actual Git trailer block.
  if [[ "$(git show -s --format='%an <%ae>' "$commit")" != "$identity" ||
        "$(git show -s --format='%cn <%ce>' "$commit")" != "$identity" ||
        "$(git show -s --format='%(trailers:key=Co-authored-by,only,unfold)' "$commit")" != "$coauthor" ]]; then
    echo "Engine proposal commit has unexpected author, committer, or co-author metadata." >&2
    return 1
  fi
}
# A dismissed proposal stays dismissed. Never edit a maintainer's branch.
pr=$(gh api --method GET "repositories/$GITHUB_REPOSITORY_ID/pulls" -f base=Venaryo -f head="isyuricunha:$branch" -f state=all -f per_page=1 --jq '.[0].number // empty')
if [[ -n "$pr" ]]; then echo "Already proposed in PR #$pr"; exit 0; fi

base=$(git ls-remote --exit-code origin refs/heads/Venaryo | cut -f1)
[[ "$base" == "$GITHUB_SHA" ]] || { echo "Base moved; rerun against the new head."; exit 1; }
files=(Dockerfile scripts/engine-pins.env packages/android/natives/rust/{Cargo.toml,Cargo.lock} packages/desktop/core/Cargo.toml packages/desktop/Cargo.lock)
git add -- "${files[@]}"
git diff --exit-code
test -z "$(git ls-files --others --exclude-standard)"
GIT_AUTHOR_NAME="$commit_name" GIT_AUTHOR_EMAIL="$commit_email" \
  GIT_COMMITTER_NAME="$commit_name" GIT_COMMITTER_EMAIL="$commit_email" \
  git commit -m "build(engine): pin official $NEXT_TAG" -m "$coauthor"
verify_commit_identity HEAD
# Recover safely if a previous run pushed but the PR creation failed.
ref_status=0
git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null || ref_status=$?
if [[ "$ref_status" == 0 ]]; then
  git fetch --depth=2 origin "refs/heads/$branch"
  test "$(git show -s --format=%P FETCH_HEAD)" = "$base"
  git diff --quiet HEAD FETCH_HEAD
  verify_commit_identity FETCH_HEAD
elif [[ "$ref_status" == 2 ]]; then
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin "HEAD:refs/heads/$branch"
else
  echo "Could not verify the update branch." >&2
  exit 1
fi
echo "name=$branch" >> "$GITHUB_OUTPUT"
