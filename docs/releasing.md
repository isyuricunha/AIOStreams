# Releasing Venaryo

Only the exact `Venaryo` branch in `isyuricunha/Venaryo` can release this project. Pushing to `main`, a pull request, a fork, or a Git tag cannot run Venaryo publication. Nothing here deploys a server, publishes app installers, or changes the upstream AIOStreams engine.

## What a Venaryo push can publish

1. Both push workflows must succeed on the **same current branch tip**: **Venaryo CI** (`validate`, `validate (linux-arm64)`, `quality`) and **Venaryo local container checks** (`Local container (amd64)`, `Local container (arm64)`). A different SHA, branch, event, attempt, or skipped check cannot authorize a release.
2. [Semantic Release](https://semantic-release.org/usage/configuration/) analyzes Conventional Commits since the last Venaryo tag. If a new version is warranted, its final prepare hook rechecks the exact checkout, branch tip and all five push checks immediately before tag creation. It then publishes tag `venaryo-vX.Y.Z` and the matching GitHub Release with generated notes. With no existing Venaryo tag, its native first version is **1.0.0**. After that, fixes bump the patch, features bump the minor, and breaking changes bump the major. Docs and housekeeping alone do not release. The version and notes are based on the Venaryo line, not the archived upstream history.
3. The same workflow hands that tag **and exact SHA** to `Venaryo container distribution`. It builds and tests OCI images natively on AMD64 and ARM64, including a generated HLS decode, before registry credentials are used. GHCR publishes those same verified artifacts to `ghcr.io/isyuricunha/venaryo:vX.Y.Z`, checks the multiarch manifest, and updates `:latest` only if that tag is GitHub's current stable release. GitHub Releases and image publication are two separate outcomes: a release page is not proof the image exists yet. Copy the published multi-architecture digest from the successful GHCR job's Actions summary or its matching version in GitHub Packages.

GitHub does not atomically check a branch tip and write a tag. If the branch advances in the remaining gap after the final check, the release still points to the previously approved snapshot; it can never switch to the new, unchecked commit. Both the GitHub release writer and the GHCR promotion writer are serialized in separate native queues. Up to 100 jobs per queue can wait, ordered by when they joined the queue; GitHub cancels arrivals beyond that limit. The manual dry run never joins the registry promotion queue.

`Venaryo` is the only automatic release branch. Existing distinct `venaryo-vX.Y.Z-rc.N` prereleases can be republished manually as their own versioned image after checks, but are never `:latest`; there is no automatic RC channel. Older upstream tags/releases remain available as historical records and don't set Venaryo's next version. The root workspace package version is not the application release version; builds read the exact Venaryo tag.

## Enablement and recovery

- Retain case-sensitive `Venaryo` as the default branch: GitHub only invokes this `workflow_run` definition from the default branch. Do not copy the publishing workflows to the fork's upstream-tracking branch. The old repository name `isyuricunha/AIOStreams` does not authorize publication, even if the files are present there during a rename.
- The built-in Actions token needs scoped write access for Git tags and Releases, and registry write access for the **separate** GHCR job. Retain branch reviews and the project environments `venaryo-release` and `venaryo-ghcr`; configured reviewer requirements still apply. Check tag rulesets, Actions permissions, and repository-to-package access in GHCR before enabling the workflow. No personal token or production secret is required.
- **The first push containing this configuration can publish 1.0.0** if the canonical rename is already complete, the five checks are green, and publication permissions are in place. Until then, no tag/image is guaranteed to exist.
- If GHCR fails, rerun the failed distribution jobs while the successful native archives are still retained, or run **Venaryo container distribution** on `Venaryo` with the exact published tag and **publish** enabled. It rechecks the source, architecture, package metadata and immutable image digest. Never overwrite an existing version that doesn't match the verified archives; report and investigate the mismatch. If a tag exists without its GitHub Release because a publish crashed, check the recorded Semantic Release run, exact Git SHA and notes before completing that GitHub release; do not repoint or delete the tag to force a retry.

## Verify without publishing

```sh
python3 -B .github/scripts/test-venaryo-release.py
npm ci --prefix .github/release --ignore-scripts --no-audit
node .github/release/test-dry-run.mjs
```

The first suite checks trigger authorization, exact CI evidence and metadata with synthetic inputs. The second runs the pinned Semantic Release engine in dry-run mode against temporary local repositories, with the real commit analyzer and notes generator but no GitHub publisher. It checks bootstrap, future version bumps, and zero releases from `main` or housekeeping. It does not authenticate to GitHub or touch GHCR.

[Upstream changelog](../CHANGELOG.upstream.md) · [Venaryo releases](https://github.com/isyuricunha/Venaryo/releases)
