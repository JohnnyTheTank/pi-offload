# Releasing

For maintainers. A GitHub release publishes to npm: the release `vX.Y.Z` starts [`release.yml`](../.github/workflows/release.yml) for `pi-offload`, and `roam-vX.Y.Z` starts [`release-roam.yml`](../.github/workflows/release-roam.yml) for the Pi Roam plugin `pi-offload-roam`. Nobody runs `npm publish` by hand, and no npm token is stored: npm trusts the workflows ([Trusted Publishing](https://docs.npmjs.com/trusted-publishers)).

Both workflows run all checks first. They stop if the tag and the version in `package.json` differ, if the changelog has no dated section for the version, or if the repository is private. A version that is already on npm is skipped, so a failed run can be started again.

## A release

1. Choose the version by [Semantic Versioning](https://semver.org/). Before 1.0, a breaking change raises the minor version.
2. In `CHANGELOG.md`, move the entries from "Unreleased" to `## [X.Y.Z] - YYYY-MM-DD`. Add the version to the links at the end of the file. pi shows these entries to users after an update.
3. Set the version and commit it with the changelog:

   ```bash
   npm version X.Y.Z --no-git-tag-version
   ```

4. If the TUI changed, run `npm run screenshots` and `npm run demo:video`. If prompts or tool descriptions changed, run `npm run test:live`; it uses real models and costs money.
5. Merge into `main` and wait for CI. Then create the release from an up-to-date `main`. It makes the tag, takes its text from the changelog and starts the workflow:

   ```bash
   notes=$(node scripts/release-notes.ts) && gh release create vX.Y.Z --target main --title vX.Y.Z --notes "$notes"
   ```

6. Check the result with `npm view pi-offload`, then install it with `pi install npm:pi-offload` (or `pi update --extensions`) and run `/offload doctor` in a project.

To test the workflow without publishing, start it by hand. That is a dry run unless you turn `dry_run` off:

```bash
gh workflow run release.yml --ref main
```

To publish again after a failed run, use "Re-run failed jobs" on GitHub, or start it on the tag with `-f dry_run=false`.

## The Pi Roam plugin

The same steps with these differences:

- The version is in `roam/package.json`, the changelog is `roam/CHANGELOG.md`, and the links at its end are not needed.
- The release is `roam-vX.Y.Z` and must not become the repository's latest release:

  ```bash
  notes=$(node scripts/release-notes.ts roam) && gh release create roam-vX.Y.Z --target main --title "Pi Roam plugin vX.Y.Z" --latest=false --notes "$notes"
  ```

- With the first release, change "Install" in [roam/README.md](../roam/README.md): it still says the package is not on npm.

## Setting it up, once

1. Make the repository public (Settings → General → Danger Zone). npm accepts provenance only from public repositories, and the README on npm and pi.dev loads its images from `main`. The whole history becomes public with it, commit e-mail addresses included.
2. In Settings → Advanced Security, turn on private vulnerability reporting. [SECURITY.md](../SECURITY.md) links to it.
3. Create the environment `release` and let only `main` and release tags use it:

   ```bash
   gh api -X PUT repos/JohnnyTheTank/pi-offload/environments/release -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"
   ```

   ```bash
   gh api repos/JohnnyTheTank/pi-offload/environments/release/deployment-branch-policies -f name=main -f type=branch
   ```

   ```bash
   gh api repos/JohnnyTheTank/pi-offload/environments/release/deployment-branch-policies -f name="v*" -f type=tag
   ```

   ```bash
   gh api repos/JohnnyTheTank/pi-offload/environments/release/deployment-branch-policies -f name="roam-v*" -f type=tag
   ```

### The first release of a package

npm can trust a workflow only for a package that exists, so the very first release needs a token.

1. On npmjs.com, create a granular access token that may read and write all packages and bypasses two-factor authentication. Let it expire after a few days. Save it as a secret of the environment:

   ```bash
   gh secret set NPM_TOKEN --env release --repo JohnnyTheTank/pi-offload
   ```

2. Release as above.
3. Delete the token on npmjs.com, and the secret:

   ```bash
   gh secret delete NPM_TOKEN --env release --repo JohnnyTheTank/pi-offload
   ```

4. On npmjs.com, open the package's Settings → Trusted publishing and add GitHub Actions with user `JohnnyTheTank`, repository `pi-offload`, environment `release`, and workflow `release.yml` (`release-roam.yml` for the plugin). Allow `npm publish`; by default only `npm stage publish` is allowed. The entry expires if nothing is published with it within two days, so add it right before the second release.
