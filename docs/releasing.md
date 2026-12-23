# Releasing

For maintainers. `pi-offload` and the Pi Roam plugin `pi-offload-roam` have their own versions, tags and workflows. Release `pi-offload` first; the plugin does not depend on the npm package.

Both workflows run only when you start them by hand. They stop unless the tag exists, points at the commit they run on, and the changelog has a section for the version.

## The first release

npm can trust a workflow only for a package that exists. So the first release uses a token, and every later one does not.

1. Merge everything into `main` and wait for CI to pass.
2. Make the repository public (Settings → General → Danger Zone). Do this before publishing: npm accepts provenance only from public repositories, and the README on npm and pi.dev loads its images from `main`. The whole history becomes public with it, commit e-mail addresses included.
3. In Settings → Advanced Security, turn on private vulnerability reporting. [SECURITY.md](../SECURITY.md) links to it.
4. On npmjs.com, create a granular access token that may read and write all packages and bypasses two-factor authentication. Let it expire after a few days. Save it as the repository secret `NPM_TOKEN`:

   ```bash
   gh secret set NPM_TOKEN
   ```

5. Put the date behind the version in `CHANGELOG.md` (`## [0.8.0] - 2027-01-15`), commit it, then tag that commit and push the tag:

   ```bash
   git tag v0.8.0 && git push origin v0.8.0
   ```

6. Run the workflow on the tag. It runs all checks, publishes with provenance and creates the GitHub release from the changelog:

   ```bash
   gh workflow run release.yml --ref v0.8.0
   ```

7. Check the result: `npm view pi-offload`, then `pi install npm:pi-offload` and `/offload doctor` in a project. The page on [pi.dev](https://pi.dev/packages/pi-offload) follows later.
8. On npmjs.com, open the package's Settings → Trusted publishing and add GitHub Actions with user `JohnnyTheTank`, repository `pi-offload` and workflow `release.yml`. Allow `npm publish`; by default only `npm stage publish` is allowed. The entry expires if nothing is published with it within two days, so add it right before the next release if none is due.
9. Delete the token on npmjs.com and the secret:

   ```bash
   gh secret delete NPM_TOKEN
   ```

If the workflow fails before the publish step, fix the problem, move the tag and run it again. A version that is on npm cannot be published a second time: fix it in the next patch version.

## Later releases

1. Choose the version by [Semantic Versioning](https://semver.org/). Before 1.0, a breaking change raises the minor version.
2. In `CHANGELOG.md`, move the entries from "Unreleased" to `## [x.y.z] - YYYY-MM-DD`. Add the version to the links at the end of the file. pi shows these entries to users after an update.
3. Set the version without a tag, and commit both files with the changelog:

   ```bash
   npm version x.y.z --no-git-tag-version
   ```

4. If the TUI changed, run `npm run screenshots` and `npm run demo:video`.
5. Merge, tag the commit on `main` as `vx.y.z`, push the tag and run `release.yml` on it as above.

`npm run test:live` runs the demo scenario against real models. It costs money and needs keys, so it is not part of the workflow. Run it before a release that changes prompts or tool descriptions.

## The Pi Roam plugin

The same steps with these differences:

- The version is in `roam/package.json`, the changelog is `roam/CHANGELOG.md`, the tag is `roam-vx.y.z` and the workflow is `release-roam.yml`.
- It needs a trusted publisher of its own, and for its first release a token of its own.
- With the first release, change "Install" in [roam/README.md](../roam/README.md): it still says the package is not on npm.

## Publishing by hand

`publishConfig` turns provenance on, which works only in CI. From your computer:

```bash
npm publish --provenance=false
```
