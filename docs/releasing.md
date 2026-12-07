# Releasing Venaryo

Venaryo versions the player independently of the AIOStreams engine. A push runs checks. Changes to client code or packaging can trigger Android debug builds or produce webOS (`.ipk`) and Tizen (`.wgt`) packages as GitHub Actions artifacts. Android debug APKs are attached only on a manual Android Check run. These are CI builds, not published installers. A push does **not** publish a GitHub Release or production installers, push an image, deploy a server, or update the engine.

## Version and history

The [release configuration](../release-please-config.json) owns a single component, `venaryo`, on the case-sensitive `Venaryo` branch. The root package is `0.0.0` before the first version PR. That PR proposes **0.1.0** from Venaryo changes after the fork baseline. Thereafter, a `fix:` bumps the patch, a `feat:` bumps the minor, and a breaking change (`feat!:` or a `BREAKING CHANGE:` trailer) bumps the major, even before 1.0. Routine chores don't need a new release.

| Artifact | Name | Meaning |
| --- | --- | --- |
| Stable Git tag and GitHub Release | `venaryo-vX.Y.Z` | Reviewed version and changelog; eligible for Latest |
| Optional candidate | `venaryo-vX.Y.Z-rc.N` | Same reviewed source, never Latest; use a positive candidate number |
| Development checkout | untagged, reported as `unreleased` | Not a public release, even if an inherited tag points here |

The release PR updates the [manifest](../.release-please-manifest.json), root package version, and [Venaryo changelog](../CHANGELOG.md) together. Inherited tags and releases remain historical; they don't set Venaryo's next version. The [upstream changelog](../CHANGELOG.upstream.md) is kept intact for attribution and troubleshooting.

## Operator checklist

1. Enable GitHub Actions for the fork, including permission for the built-in token to create pull requests. Keep required branch protection and reviews. Create the labels `venaryo: release pending` and `venaryo: released` once. Add required reviewers or branch restrictions to the `venaryo-release` environment if they are part of your approval policy. Workflow dispatch must be present on the default branch.
2. Under **Actions → Venaryo release → Run workflow**, select branch **Venaryo** and operation **prepare**. This opens or updates a version PR. It cannot create a GitHub Release. Review its changes and notes, fix omissions in the underlying commits as necessary, and merge normally. If GitHub asks a maintainer to approve the bot-created PR's workflow run, approve that run; do not bypass protection.
3. Copy the full merge commit SHA, **not** the PR head SHA. Wait for both push workflows on that exact commit. **Venaryo CI** must report success for `validate`, `validate (linux-arm64)` and `quality`; **Venaryo local container checks** must pass both `Local container (amd64)` and `Local container (arm64)`. A successful PR or a green earlier run is not sufficient.
4. Run **Venaryo release** manually again on **Venaryo**. Enter the merged version PR's SHA (optional if it is the current tip). Choose **stable** with no candidate number, or **rc** with e.g. **1**. Only a merge already on this branch and matching the generated version PR, release label, package, manifest and notes is eligible. A stable release requires a separate dispatch after an RC. No image is pushed by either operation.
5. Inspect the published tag, target SHA, notes and prerelease flag on the Releases page. If an image is required, use the separate image publication workflow and its own approval. A GitHub Release is not evidence of a registry push, a successful upgrade or a deployment.

**If something fails:** Missing or skipped checks block publication. Fix and revalidate; never repoint an existing tag. A rerun can finish the same publication if a tag already points at the verified SHA or the release already exists with the correct state. Do not remove a pending marker just to unlock a new version PR. Do not promote an older stable over a newer one. To correct a published defect, make a new fix and version PR; production rollbacks are a separate operator decision.

## Local verification (no GitHub writes)

```sh
python3 -B .github/scripts/test-venaryo-release.py
pnpm release
```

The first command exercises CI evidence rejection, notes, PR provenance, candidate rules and build metadata with synthetic fixtures. The second prints the current local plan, or explains that no version PR is merged. Neither creates a tag or posts anything.

To reproduce the check against the **actual release-please library** in the pinned action, install it in a temporary directory (not the workspace dependencies) and run:

```sh
scratch=$(mktemp -d)
npm install --prefix "$scratch" --no-save --ignore-scripts release-please@17.6.0
NODE_PATH="$scratch/node_modules" node .github/scripts/test-venaryo-release-please.cjs
```

This simulation uses the repository's configuration and a read-only fixture including upstream releases, an unrelated nightly and an RC. It checks the first version, later fix/feature/breaking bumps, an empty release, actual changelog and manifest output, and the identity of the generated PR. It does not call GitHub or publish artifacts. The action and library versions are paired; update the simulation alongside any action upgrade.

See [Release Please manifest configuration](https://github.com/googleapis/release-please/blob/v17.6.0/docs/manifest-releaser.md), [the pinned action's inputs](https://github.com/googleapis/release-please-action/blob/45996ed1f6d02564a971a2fa1b5860e934307cf7/action.yml), and [GitHub's token behavior](https://docs.github.com/en/actions/concepts/security/github_token).
