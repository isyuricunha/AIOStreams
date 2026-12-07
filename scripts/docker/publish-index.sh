#!/usr/bin/env bash
# Publish the exact native OCI archives that passed the offline media smoke tests.
# The registry destination is fixed. Re-running cannot replace a different version.
set -euo pipefail
: "${TAG:?}" "${SHA:?}" "${ARCHIVES:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_STEP_SUMMARY:?}"
[[ $GITHUB_REPOSITORY == isyuricunha/AIOStreams ]]
[[ $SHA =~ ^[a-f0-9]{40}$ ]]
number='(0|[1-9][0-9]*)'
[[ $TAG =~ ^venaryo-v${number}\.${number}\.${number}(-rc\.[1-9][0-9]*)?$ ]]
image=ghcr.io/isyuricunha/venaryo
version=${TAG#venaryo-}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
all='["amd64","arm64"]'
for arch in amd64 arm64; do
  archive="oci-archive:$ARCHIVES/$arch.tar"
  skopeo inspect --raw "$archive" > "$work/$arch.json"
  jq -e --argjson arches "[\"$arch\"]" -f scripts/docker/verify-platforms.jq "$work/$arch.json" >/dev/null
  # Inspect the actual image config as well as the enclosing release run.
  skopeo --override-os linux --override-arch "$arch" inspect --config "$archive" |
    jq -e --arg sha "$SHA" --arg version "$version" --arg arch "$arch" '
      .architecture == $arch and .os == "linux"
      and .config.Labels["org.opencontainers.image.revision"] == $sha
      and .config.Labels["org.opencontainers.image.version"] == $version' >/dev/null
done
# Check the immutable tag before writing blobs. Fail closed on auth, transport,
# rate-limit and other errors; only a registry "not found" means a new version.
exists=false
if skopeo inspect --raw "docker://$image:$version" > "$work/remote" 2>"$work/error"; then
  exists=true
elif ! grep -Eiq 'manifest unknown|name unknown|MANIFEST_UNKNOWN|NAME_UNKNOWN' "$work/error"; then
  cat "$work/error" >&2; exit 1
fi
verify_index() {
  jq -e --argjson arches "$all" -f scripts/docker/verify-platforms.jq "$1" >/dev/null || return 1
  diff -u <(jq -rs '[.[].manifests[].digest] | sort[]' "$work/amd64.json" "$work/arm64.json") \
          <(jq -r '[.manifests[].digest] | sort[]' "$1")
}
if "$exists"; then
  verify_index "$work/remote" || { echo 'Refusing to replace an existing release tag.' >&2; exit 1; }
else
  refs=()
  for arch in amd64 arm64; do
    digest="sha256:$(sha256sum "$work/$arch.json" | cut -d' ' -f1)"
    skopeo copy --all --preserve-digests "oci-archive:$ARCHIVES/$arch.tar" "docker://$image@$digest"
    refs+=("$image@$digest")
  done
  docker buildx imagetools create --dry-run "${refs[@]}" > "$work/proposal"
  verify_index "$work/proposal"
  docker buildx imagetools create --tag "$image:$version" "${refs[@]}"
  skopeo inspect --raw "docker://$image:$version" > "$work/remote"
  verify_index "$work/remote"
fi
digest="sha256:$(sha256sum "$work/remote" | cut -d' ' -f1)"
# Only GitHub's current stable release may advance latest; never promote an RC.
if [[ $TAG != *-rc.* ]]; then
  latest=$(gh api "repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)
  if [[ $TAG == "$latest" ]]; then
    skopeo copy --all --preserve-digests "docker://$image@$digest" "docker://$image:latest"
    skopeo inspect --raw "docker://$image:latest" > "$work/latest"
    cmp "$work/remote" "$work/latest"
  fi
fi
printf 'Published `%s:%s` as `%s@%s` (linux/amd64 and linux/arm64).\n' \
  "$image" "$version" "$image" "$digest" >> "$GITHUB_STEP_SUMMARY"
