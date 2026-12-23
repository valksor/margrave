# Contributing to margrave

Contributions to margrave are welcome.

## Getting started

### Prerequisites

- Node 26 or newer. Run `nvm use` to select the version pinned in `.nvmrc`. The release binary embeds that version.
- pnpm 12. Install the version listed in the `packageManager` field of `package.json`. See the [pnpm installation instructions](https://pnpm.io/installation).

### Setup

1. Fork the repository.
2. Clone your fork:
   ```bash
   git clone https://github.com/your-username/margrave.git
   cd margrave
   ```
3. Install dependencies and build:
   ```bash
   nvm use
   pnpm install --frozen-lockfile
   pnpm run build
   ```
   `pnpm run build` also downloads the pinned ripwire into `vendor/ripwire/`, the only ripwire margrave runs. See "Where ripwire comes from" in the README.

## Development

- CodeQL CLI with the JavaScript and GitHub Actions query packs. Put `codeql` on your PATH. See the [CodeQL CLI setup instructions](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/scan-from-the-command-line/set-up-codeql-cli).

### Available scripts

- `pnpm build` - Compile `src/` to `dist/` with tsrs, then make sure `vendor/ripwire/` holds the pinned ripwire
- `pnpm build:sea` - Build the standalone development executable at `build/dev/bin/margrave-dev`. The build appends `-dirty` to the package version and ad-hoc signs the executable on macOS. The executable embeds the Node version in `.nvmrc`.
- `pnpm test` - Run the coverage tests and the local CodeQL scan
- `pnpm test:unit` - Run the tests under c8 (`node --test test/`; no network, temporary `MARGRAVE_HOME`). It fails when line, branch, function, or statement coverage of `src/` is below 100%. The coverage gate needs a non-root user, because the tests that need unreadable files skip as root. The run also writes `coverage/lcov.info`, which CI uploads to Coveralls
- `pnpm test:codeql` - Scan JavaScript, TypeScript, and GitHub Actions with CodeQL. Each finding prints as an error and fails the command
- `pnpm lint` - Check the code with oxlint, including type-aware rules and type errors in the linted files (via tsrs-lint), then run the changelog check, `node scripts/check-changelog.mjs`
- `pnpm lint:fix` - Apply oxlint's automatic fixes
- `pnpm scan:docs` - Run the vendored ripwire over the files agents read that git tracks (`.md`, `.mdx`, `.mdc`, `.mcp.json`, `.cursorrules`), except `test/fixtures/`, and fail on injected instructions, exfiltration commands, frontmatter overrides, and a file that is not UTF-8 text. It needs the vendored ripwire, which `pnpm build` fetches
- `pnpm format` - Format all files with prettier
- `pnpm format:check` - Check formatting without writing
- `pnpm typecheck` - Type-check with `tsrs --noEmit`
- `pnpm knip` - Find unused files, exports, and dependencies
- `pnpm bump` - Move every dependency to its latest release and the exact pins under `overrides:` in `pnpm-workspace.yaml` to the newest release past `minimumReleaseAge`. pnpm leaves a dependency pinned to a pre-release where it is; bump it by hand. The command runs the published `@valksor/bump` package from `npm.valksor.com`, which needs no login. Its source is not in this repository; to read it, run `npm pack @valksor/bump@0.1.1 --@valksor:registry=https://npm.valksor.com/`. The `--before` date in the script fixes the versions of the package's own dependencies. To take a new package version or fixes in its dependencies, move `--before` to a time after those releases (and after the package version you pin), then check that `pnpm bump --help` still runs

`pnpm install` also sets up a lefthook pre-commit hook. The hook runs oxlint `--fix` and prettier on the staged files and stages the fixed files again. If you stage only some changes of a file, the commit holds only those changes, with the fixes applied. The other changes stay unstaged in your working tree. After an install with `--ignore-scripts`, run `pnpm run prepare` to set up the hook. Do not run `lefthook install` directly: it reads a global `core.hooksPath`.

A pre-push hook checks every commit being pushed, reading each from the commit and not from the working tree: the commits that are not on `origin/master` need a changelog fragment, every file agents read is scanned at the tip of the push, and each commit below the tip is scanned for the files it touched and read for a secret in its changelog files. A wrong name, a wrong shape, or a link that a later commit repaired does not stop the push. A secret does, because it would stay in the pushed history. Both checks stop the push when they fail. The scan needs the vendored ripwire, which `pnpm build` fetches, and it stops the push without it. On a platform without a prebuilt ripwire, `LEFTHOOK_EXCLUDE=push git push` skips the checks for that one push. CI checks the push anyway, on `master` only after the push is public. `git push --no-verify`, `LEFTHOOK=0`, and an install with `--ignore-scripts` skip the hook as well.

CI runs the audit of production dependencies, lint, format check, typecheck, tests, knip, and the ripwire scan of the files agents read on every push and pull request. Run them locally before you open a pull request.

CI also runs actionlint. To update its pin in `.github/scripts/lint-workflows.sh`, download the Linux x86-64 archive for the new release and verify its [signed build attestation](https://cli.github.com/manual/gh_attestation_verify) before extraction. Use `gh attestation verify` with `--repo rhysd/actionlint`, `--signer-workflow rhysd/actionlint/.github/workflows/release.yaml`, `--source-ref refs/tags/v<version>`, `--source-digest <reviewed-commit>`, `--deny-self-hosted-runners` and `--format json`. Update the version and the SHA-256 from the verified statement's subject for that archive together.

For a local test run without coverage, use a temporary Node compile cache to speed up CLI child processes.

```sh
(
  cache_dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$cache_dir"' EXIT
  NODE_COMPILE_CACHE="$cache_dir" node --import ./test/isolate-store.ts \
    --import ./test/no-vendored-ripwire.ts --test --test-concurrency=2 test/cli-git.test.ts
)
```

Keep the cache disabled for `pnpm test:unit` because cached code can reduce [V8 coverage precision](https://nodejs.org/api/module.html#limitations-of-the-compile-cache).

### Project structure

```
src/          # TypeScript sources (cli.ts is the entry point)
test/         # node:test tests; helpers.ts holds a fake ripwire for scan tests
scripts/      # ensure-ripwire.mjs: fetches the pinned ripwire; build-sea.mjs: builds the standalone executable; check-changelog.mjs: the changelog check; changelog-rules.mjs: the rules of the changelog's text; release-notes.mjs: writes the release notes from the fragments; check-push.mjs: the pre-push hook; scan-markdown.mjs: the ripwire scan of the files agents read; files-at.mjs: reads what a commit holds
changelog/    # one fragment per change; README.md has the format
CHANGELOG.md  # every release so far; the release workflow writes it
```

Tests use a fake ripwire, so they do not depend on the ripwire you have installed.

## Changelog

Each feature adds one fragment, `changelog/YYYY-MM-DD-<slug>.md`, in the push that lands it, including a fix, a security fix, and a tooling change. A push that lands several features adds several. The format and the types are in [changelog/README.md](changelog/README.md).

The changelog check runs at the end of `pnpm lint`, which CI runs on every push and pull request. It fails on a fragment with a wrong name or format, on a secret or a link in a fragment or in `CHANGELOG.md` (outside the generated commit-link prefix), and on a push to `master` or a pull request that changes the repository and adds no fragment. Commits by Dependabot need none. When a push to `master` fails the check, add the fragment in a new commit and push again: the next release ships with its notes. The check sees that a fragment was added. Whether each feature has its own fragment is checked in review. The release notes of a release start with the fragments it adds, grouped by type, each bullet carrying the commit link of the commit that added its fragment and credit for an outside contributor; [changelog/README.md](changelog/README.md) has the attribution rules. The release workflow also puts that section into `CHANGELOG.md`, in the commit that bumps the version. The file lists every release so far, so do not edit it by hand.

## Pull requests

1. Branch from `master` and keep each pull request to one change.
2. Add a changelog fragment for the change.
3. Add or update tests for the behavior you change.
4. Make sure `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, and `pnpm knip` pass.
5. Fill in the pull request template.

By contributing you agree that your contribution is licensed under the project's [BSD-3-Clause license](LICENSE).

## Commit messages and releases

Every push to `master` publishes a release. The first line of the commit message selects the version bump:

- `[major]` in the first line: major bump.
- `[minor]` in the first line: minor bump.
- Anything else: patch bump.

Only the first line counts. A token in the body of the message, such as in a squashed commit, does not change the bump. The release workflow commits the new version, with the section of the release in `CHANGELOG.md`, to `master` itself, so do not bump the version in `package.json` by hand.

### Store compatibility

A release must work with stores created by supported earlier releases. If a change makes their source records, index, or snapshots incompatible, ship a tested migration with the same release. Local CLI and stdio must upgrade supported stores after creating a recoverable backup. Document how to use `margrave migrate` for hosted stores and how to roll back. Preserve installed sources, pinned refs, snapshots, and skill content.

Test the upgrade from a populated store created by the previous format. Keep that fixture in the release test suite for as long as the upgrade path is supported. Check that the CLI, local MCP server, and hosted MCP handler can find and load existing skills after the upgrade. A clean-install test alone does not cover an upgrade.

### macOS signing

Releases sign the macOS `margrave` binary and ripwire in the `sign-macos` job and have Apple notarize them. A release fails until the signing setup below exists. `sign-macos` submits both binaries to Apple without waiting, and the release is published at once as a pre-release. The `Notarize release` workflow (`notarize.yml`) waits up to 6 hours for Apple's verdict on a hosted macOS runner. When Apple accepts, it makes the release a normal release. The promotion lets GitHub pick the latest release by creation date and version (`make_latest=legacy`), so a late promotion does not replace a newer latest release. Homebrew follows the latest release. If the check fails, the release stays a pre-release, and GitHub notifies whoever pushed the commit, under their notification settings. The log of the failed job says which case applies. On a timeout, or when GitHub assigned no runner, re-run the failed jobs. On a key or API error, fix the secrets, then re-run. Start each re-run within 3 days of the build. After that, the submission artifact is gone and you must release again. On a rejection, read the notarytool log, fix the cause, and release again; delete the pre-release or leave it. The workflow also uses `release-signing`. Under `workflow_run`, the master-only branch rule of that environment does not apply, so the `if:` of the workflow is what keeps other branches and forks away from the API key. If the environment gets a required reviewer, every check waits for approval.

1. Create the GitHub Environment `release-signing` (Settings → Environments). Add a deployment-branch rule that allows `master` only, with no tags, before you add any secret. A required reviewer is optional. GitHub also creates this environment by itself, without a branch rule, the first time a workflow run names it, so check that the rule is there before step 2.
2. Add these five secrets to that environment:
   - `MACOS_CERT_P12`: export the Developer ID Application certificate with its private key as a `.p12` file from Keychain Access, then run `base64 -i cert.p12 | pbcopy`.
   - `MACOS_CERT_PASSWORD`: the password you set for that export.
   - `APPLE_API_KEY_P8`: create an App Store Connect API key (Users and Access → Integrations → Team Keys, role Developer) and download the `.p8` file. You can download it only once. Then run `base64 -i AuthKey_XXXX.p8 | pbcopy`.
   - `APPLE_API_KEY_ID`: the key ID of that API key.
   - `APPLE_API_ISSUER_ID`: the issuer ID shown on the same page.

Rotation: when the certificate expires or the API key is revoked, replace the secrets. The next release uses them.

Runner: `sign-macos` runs on the self-hosted runner `Vairogs-signing` (label `macos-signing`) in the org runner group `signing`. That group lets only listed workflows use the runner. To let another repo sign, add its release workflow with its ref (for example `valksor/<repo>/.github/workflows/release.yml@refs/heads/master`) to the group. The runner runs as the Mac's user, as a LaunchAgent, so it is online only while that user is logged in; a release waits until it is. It needs macOS 15 or later (for `/usr/bin/jq`) and the Xcode Command Line Tools in `/Library/Developer/CommandLineTools` (the job calls `notarytool` there directly), and the job uses only system tools (`PATH` is `/usr/bin:/bin:/usr/sbin:/sbin`). During a release a temporary keychain with the same identity is on that user's search list, so a manual `codesign` by identity name can report an ambiguous identity until the job ends. Limits: other jobs that run as the same macOS user (for example on the `Vairogs` runner) can change this runner's files or leave a process running, and such a change runs before the job; the system PATH only stops tools planted in PATH directories. The Developer ID key is also in that user's login keychain. The smoke test runs the signed `margrave` and ripwire on that machine as that user, after the job's key files and keychain are gone, so a compromised build has the same reach as another job on that user (see Limits above), on every release. Only a separate macOS user for the runner removes these risks.

Trust: the valksor Team ID vouches for two binaries. One is upstream ripwire: the job signs only a binary that is byte-identical to the pinned upstream tarball (`scripts/ensure-ripwire.mjs`), which limits that risk. The other is `margrave`, which this repo builds from its own source, its production dependencies, and the Node version in `.nvmrc`, in a CI job that also runs the build tooling from `devDependencies` (tsrs and esbuild, among others). It is signed with `.github/entitlements.plist`: only `allow-jit` and `allow-unsigned-executable-memory`. `disable-library-validation` and `allow-dyld-environment-variables` are left out on purpose, because they allow dylib injection. A native addon would need `disable-library-validation` and a new review. `sea-config.json` sets `execArgvExtension` to `none`, so the signed binary ignores `NODE_OPTIONS`.

Node security releases: the binary embeds the Node version in `.nvmrc`. Dependabot does not track `.nvmrc`. After a Node security release, bump `.nvmrc` and release margrave again.

## Reporting issues and conduct

- Report bugs and feature requests with the issue template.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).
- This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
