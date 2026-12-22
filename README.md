# margrave

[![Test](https://github.com/valksor/margrave/actions/workflows/test.yml/badge.svg)](https://github.com/valksor/margrave/actions/workflows/test.yml)
[![CodeQL](https://github.com/valksor/margrave/actions/workflows/codeql.yml/badge.svg)](https://github.com/valksor/margrave/actions/workflows/codeql.yml)
[![Coverage Status](https://coveralls.io/repos/github/valksor/margrave/badge.svg?branch=master)](https://coveralls.io/github/valksor/margrave?branch=master)

margrave keeps agent skills (folders with a `SKILL.md`) in one store. It does not install them into any agent. An agent asks for what it needs in plain words, gets ranked suggestions, and loads one skill from the store.

- `margrave find "<task>" --category general` returns ranked skills.
- `margrave load <id>` prints one skill.
- `margrave mcp` runs a stdio MCP server with the same functions, for agents that use MCP.
- `margrave/hosted` exports the same MCP tools over HTTP, for a server that hosts its own skill store.

Skills are not loaded into the agent by default, so 1000+ installed skills cost nothing per session.

## 1. Install margrave itself

The release bundles and the Homebrew formula need no Node. The npm package and a build from source need Node 26 or newer. Run `nvm use` to select the version pinned in `.nvmrc`. The release binary embeds that version.

### From source

If you already have a `margrave-dev` wrapper in `~/.local/bin`, move it aside before creating the symlink.

```sh
nvm use && pnpm install --frozen-lockfile && pnpm run build:sea
mkdir -p ~/.local/bin
ln -s "$PWD/build/dev/bin/margrave-dev" ~/.local/bin/margrave-dev
~/.local/bin/margrave-dev version
```

Add `~/.local/bin` to `PATH` if needed. Create the symlink once. Later builds update its target. Each development binary reports the package version with a `-dirty` suffix. The executable reads its version and finds the vendored ripwire through the bundle layout. See [Where ripwire comes from](#where-ripwire-comes-from).

If an older install from this checkout with `pnpm add -g "$PWD"` still shadows Homebrew, remove it with `pnpm remove -g margrave`.

### From a release

Every push to `master` publishes a release at https://github.com/valksor/margrave/releases with these assets. The bundles need no Node. The npm package needs Node 26 or newer.

| Asset                                                                                | Contents                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `margrave-v<version>-linux-x64.tar.gz`, `-linux-arm64.tar.gz`, `-macos-arm64.tar.gz` | A `margrave/` directory with the standalone binary `bin/margrave` (it embeds Node 26), ripwire in `vendor/ripwire/`, `package.json`, and the license files. Nothing else to install. |
| `margrave-v<version>.tgz`                                                            | The npm package. It does not carry ripwire: run `node <package dir>/scripts/ensure-ripwire.mjs` once to fetch the pinned one. Without it, `install` and `update` refuse.             |

Homebrew (macOS arm64, Linux):

```sh
brew install valksor/tap/margrave
```

The tap checks for new releases every 6 hours, so `brew upgrade` can trail a release by up to 6 hours. If you installed a bundle before, remove its `~/.local/bin/margrave` symlink: the first `margrave` on `PATH` wins.

Bundle:

```sh
gh release download --repo valksor/margrave --pattern 'margrave-v*-linux-x64.tar.gz'   # or curl -LO <asset URL>
gh attestation verify margrave-v*-linux-x64.tar.gz --repo valksor/margrave
tar -xzf margrave-v*-linux-x64.tar.gz
mkdir -p ~/.local/bin
ln -s "$PWD/margrave/bin/margrave" ~/.local/bin/margrave
```

Symlink `margrave/bin/margrave`. Do not copy it: margrave finds `vendor/ripwire` next to the real binary.

The Linux bundles embed the official glibc build of Node, so a host with an old glibc must use the npm package. musl (Alpine) is not supported: the bundles need glibc, and ripwire has no musl build, so there `scripts/ensure-ripwire.mjs` fails and `install` and `update` refuse. Use the Docker image on such a host.

`~/.local/bin` must be on `PATH`. If it is not, add `export PATH="$HOME/.local/bin:$PATH"` to your shell's rc file and open a new shell.

Package:

```sh
pnpm add -g ./margrave-v<version>.tgz
```

On macOS, the bundle's `margrave` and ripwire are signed with a Developer ID. A new release stays a pre-release until Apple's notarization accepts it (usually minutes, sometimes hours), then becomes the latest release. Gatekeeper checks the notarization online at the first run, so a browser download made before that, or used offline, can be blocked. In that case, run `gh attestation verify` on the file first, extract that same file, then clear the quarantine flag on the bundled `margrave` and ripwire only: `xattr -d com.apple.quarantine margrave/bin/margrave margrave/vendor/ripwire/ripwire`.

#### Upgrading from 0.1.2 or earlier

The bundle, and so the Homebrew install, no longer has `dist/cli.js`. In this order:

1. Bundle only: point the old symlink at the new binary, from the directory you extracted the new bundle in: `ln -sf "$PWD/margrave/bin/margrave" ~/.local/bin/margrave`. Homebrew updates its own `margrave` command.
2. Run `margrave wrap <agent>` again and apply its output. Old agent configs run `node .../dist/cli.js mcp`, which no longer exists. Bundle users: run it as `~/.local/bin/margrave wrap <agent>`, so the config keeps the symlink path and survives the next bundle upgrade; run by name, it prints the bundle's real location.

### With Docker

GitHub Container Registry publishes `ghcr.io/valksor/margrave:latest` and a `v<version>` tag for `linux/amd64` and `linux/arm64`. Use a version tag to select a release. Use an image digest to pin the exact image. Sign in to GHCR with an account that has package read access if the package is private.

```sh
docker run --rm -v margrave:/home/margrave/.margrave ghcr.io/valksor/margrave:latest install vercel-labs/agent-skills
```

Use the same volume on later runs to keep the skill store. GitHub creates new GHCR packages as private. If an existing package denies workflow pushes, grant `valksor/margrave` Write under **Manage Actions access** in the package settings.

The image points to the matching Debian source archives by digest. Set `image` to the local runtime image you want to inspect.

```sh
image=ghcr.io/valksor/margrave:latest
platform=$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')
sources=$(docker image inspect "$image" --format '{{index .Config.Labels "io.github.valksor.margrave.debian-sources"}}')
container=$(docker create --platform "$platform" "$sources" true)
docker cp "$container:/debian-sources" ./debian-sources
docker rm "$container"
```

## 2. Install a skill source

```sh
margrave install vercel-labs/agent-skills     # GitHub repo (skills.sh format)
margrave install ~/.agents/skills             # local directory
margrave install https://example.com/team/skills.git --ref v2
```

Repeat `--skill <name>` to install named skills from a source. Omit the option to install every skill that the source provides. To add another skill to a selective install, run `margrave update <source-id> --skill <name>`. The update keeps the existing selection. If the new revision drops a selected skill, Margrave keeps the installed revision.

A version 2 lock records selections and whole-skill revisions. Margrave also restores existing version 1 locks for full Git sources.

`install` prints the source id and the skill ids it found. Skills live in `~/.margrave` (set `MARGRAVE_HOME` to move it).

## 3. Connect an agent

`margrave wrap <agent>` prints setup text and writes nothing. It uses absolute paths, so the agent's own PATH and nvm state do not matter. From a release binary it prints the binary itself: the path you started it by when that contains a `/` (Homebrew's `margrave` command does this, so the output survives `brew upgrade`), otherwise the real location of the binary. From the npm package or a source build it prints `process.execPath` and the absolute `dist/cli.js`. It passes `MARGRAVE_HOME` when that is set.

```sh
margrave wrap claude    # a `claude mcp add` command, then the instruction snippet
margrave wrap codex     # a [mcp_servers.margrave] block for ~/.codex/config.toml, then the snippet
margrave wrap bb        # the claude command line, with a note that bb runs the provider's MCP config
margrave wrap generic   # the plain command line, then the snippet
```

Example for a release binary (`margrave wrap claude`):

```sh
claude mcp add margrave -- /home/you/margrave/bin/margrave mcp
```

The same command from the npm package or a source build:

```sh
claude mcp add margrave -- /usr/local/bin/node /path/to/margrave/dist/cli.js mcp
```

Run the printed command yourself, and add the snippet to the agent's instructions.

## 4. Check it

```sh
margrave find "profile rendering performance" --category react
margrave load <id from the result>
```

Set `MARGRAVE_SKILLS_SH=1` to enable public suggestions for the CLI and stdio MCP. Pass a short capability description as `--catalog-query` or the MCP `catalogQuery` argument. Only that description goes to skills.sh, and only after a local miss. Include the technology in the public query if it matters for suggestions. Keep task details in the installed search.

```sh
MARGRAVE_SKILLS_SH=1 margrave find "precise local task" --category terraform --catalog-query "terraform modules"
```

`{"task":"precise local task","category":"terraform","catalogQuery":"terraform modules"}`

Each suggestion shows its id, a link to its catalog page, and, for the CLI and stdio MCP, a manual install or update command. Public suggestions are unverified until installed and scanned. Margrave does not show install counts, because anyone can inflate them. Check the publisher and review the files before installing. Use `margrave install owner/repo --skill <name>` for a new source or `margrave update <source-id> --skill <name>` to expand a selective install. In `margrave find --json`, each suggestion carries `id`, `source`, `url`, and `installCommand`.

## Commands

| Command                                                                                                          | What it does                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `margrave install <spec> [--ref R] [--allow-unsafe] [--skill NAME ...]`                                          | Add a source with at least one valid skill. The first path from a Git repository sets its branch or tag. Additional paths use the same installed commit. Margrave scans each path before publication.                                                                                        |
| `margrave update [source] [--ref R] [--allow-unsafe] [--skill NAME ...]`                                         | For Git, rescan all installed paths of the repository, then publish the new revision together. Keep retired snapshots for readers and print the commits and skill changes. Local updates reindex the registered directory. Omit the source to update all repositories and local directories. |
| `margrave remove <source>`                                                                                       | Unregister the source and remove its compatibility link. Keep retired Git snapshots for readers. The command leaves registered local directories untouched.                                                                                                                                  |
| `margrave prune`                                                                                                 | Reclaim retired Git snapshots and idle MCP runtime directories for this store. Stop all readers, writers and MCP launchers before running it.                                                                                                                                                |
| `margrave list [--skills] [--json]`                                                                              | Sources with kind, ref, commit, and skill count. `--skills` adds every skill id and its description.                                                                                                                                                                                         |
| `margrave find "<task>" --category CATEGORY [--limit N] [--json] [--explain] [--browse] [--catalog-query QUERY]` | Top N recommended skills (default 5, clamped to 1..25). Use `general` to search across technologies. With no recommendation it exits 0 and prints `no match`. Use `--explain` to include weak matches and see why each skill matched.                                                        |
| `margrave load <id> [--json] [--revision <hash>]`                                                                | Prints a header and the `SKILL.md` body. The header has `skill:`, `source:`, `commit:`, `base:` (the absolute skill directory, so relative references such as `references/x.md` resolve), the raw frontmatter, and the file list.                                                            |
| `margrave load <id> --file <rel> [--revision <hash>]`                                                            | Prints one file in the skill directory. See "Path guard".                                                                                                                                                                                                                                    |
| `margrave reindex`                                                                                               | Rescan all sources and rebuild `index.db`.                                                                                                                                                                                                                                                   |
| `margrave mcp`                                                                                                   | stdio MCP server (see below).                                                                                                                                                                                                                                                                |
| `margrave wrap <claude\|codex\|bb\|generic>`                                                                     | Print setup text.                                                                                                                                                                                                                                                                            |
| `margrave version`                                                                                               | Print the version (`--version` and `-v` do the same).                                                                                                                                                                                                                                        |

`margrave list --skills --json` returns the same catalog as `GET /skills.json` for the same current store. The source records contain `id`, `kind`, `ref`, `commit`, and `skillCount`. The skill records contain `id`, `name`, `description`, and `source`, which matches the owning source ID. When a Git repository has multiple installed paths, `bundles` gives its `id`, `label`, and member IDs in `sources`. Use `margrave list --json` for full local source records.

`<source>` is a source id or the original spec you installed it with.

If a repository has mixed revisions, run `margrave update <source-id>` to use that path's tracking ref for the entire repository. To choose another branch or tag, pass a fully qualified ref such as `--ref refs/heads/main`. A targeted update applies `--skill` and `--allow-unsafe` only to the named path. If any installed path fails validation or the scan, the repository keeps its current revisions.

`margrave check [source] [--json]` reports updates and installed-file drift for the current catalog. It exits 1 when a source needs attention.

`margrave lock export > margrave-lock.json` records installed Git commits and whole-skill revisions. Repeat `--source <id>` to export selected Git sources from a mixed store.

`margrave lock restore margrave-lock.json` verifies and restores the locked Git sources. Use a clean store for an exact catalog. Restore keeps unrelated installed sources and rejects conflicting copies.

For a lock with one new Git source, a complete scan that reports a reviewable critical finding also prints a fingerprint and the path to its report. Review the report at that path before passing the fingerprint to `margrave lock restore margrave-lock.json --accept-scan HASH`. Margrave fetches the locked commit and repeats the scan before it publishes the source. It accepts only the same complete findings on the same staged tree. The approval applies to that restore. A lock with several sources prints no fingerprint: restore the refused source from a lock that holds only that source. If the source is already installed, run `margrave remove <source>` first. Later updates scan without using the approval as a baseline.

Git reindex verifies the installed files against the accepted manifest. If the files differ, the command reports drift and keeps the accepted revision. Restore the source from a verified lock or restore a known-good backup. Local reindex refreshes the authoring index. An unscanned local revision has unknown scan provenance.

If a restore stops during publication, run the same command again. Margrave verifies completed content and resumes the restore.

`margrave update <source> --ref refs/heads/<name>` selects a different branch. Use `refs/tags/<name>` for a tag. The new tracking ref is saved after a successful update.

### Specs

Checked in this order:

1. `./`, `../`, `/`, `~`: a local path.
2. `https://`, `git@`, `file://`: a git URL.
3. `owner/repo[/sub/path]`: GitHub (`https://github.com/<owner>/<repo>.git`), even when a relative directory with that name exists.

A spec or `--ref` that starts with `-` is refused. A `..` subpath segment is refused.

### Ids

- Source id: GitHub `owner__repo` (with `__sub__path` for a subpath), git URL `host__path`, local `local__<basename>-<6 hex of sha1(realpath)>`. Characters outside `[A-Za-z0-9._-]` become `-`.
- Skill id: always `<source-id>/<name>`. Installing another source never renames an existing skill.
- A bare `name` works as an alias only when exactly one source has it. An ambiguous name is an error that lists the qualified ids. `find` always prints qualified ids.

### Skills

A skill is a directory with a `SKILL.md` whose frontmatter (YAML) has `name` and `description`. A `SKILL.md` without both is skipped with a warning on stderr. The walk skips `.git` and `node_modules`. A directory of a source, or a file of a skill, that cannot be read fails `install`, fails that source in `update`, and is reported by `check`. `install` also refuses a source when the scanner reports a file it cannot read. `lock restore` fetches the locked commit again and replaces a snapshot with a directory or a skill file it cannot read. If a restore is already pending for that source and its snapshot is still in place, the command fails until the snapshot is readable again. `reindex` skips a source it cannot read with a warning, keeps its index rows, and still exits 0.

- Git sources follow no symlink. A symlinked skill directory or `SKILL.md` is skipped with a warning.
- The stored copy of a git source keeps no `.git` directory. A copy installed by an earlier version drops it at the next `margrave update`.
- A git source with a subpath, such as `owner/repo/skills`, stores only that subpath: the files that the install scan covers. A skill that needs shared files elsewhere in its repository must be installed from a path that contains them. A copy installed by an earlier version drops the other files at the next `margrave update`.
- A symlink in a git source whose target is missing, or is outside the installed subpath, is skipped with a warning.
- Local sources follow directory symlinks. A symlinked `SKILL.md` is skipped. A set of visited real paths stops cycles.

### Path guard

`load --file` and the MCP `read_skill_file` tool refuse absolute paths and any path whose real path does not start with the real path of the skill directory plus a path separator. A symlink out of the skill directory is refused. A path that has a `.git` component is refused.

### Terminal output

Names, descriptions, and the `load` header lose control characters and ANSI escapes in human output. `--json` output and `load` bodies are never changed. Scan warnings on stderr show control characters as `\xNN`.

## Install scan and `--allow-unsafe`

`install` and `update` scan the new content before it reaches the store, with ripwire and then with margrave's own checks. ripwire runs as:

```sh
ripwire security --scan-skills=<dir>
```

This syntax was checked against `ripwire --help` and against a clean directory (exit 0, `<skillscan files="1" findings="0" verdict="clean">`).

| ripwire exit                                                                      | margrave                       |
| --------------------------------------------------------------------------------- | ------------------------------ |
| 0                                                                                 | continue                       |
| 1 (WARN)                                                                          | print the summary and continue |
| 2 (CRITICAL), 3 (could not read), any other code, or output that cannot be parsed | refuse                         |
| no `vendor/ripwire/`, or its `VERSION` stamp is not the pinned version            | refuse                         |

A scan that finds nothing prints nothing, unless ripwire left something unchecked. ripwire skips folders such as `node_modules`, `dist`, and `vendor`, and it has no check for network use in languages such as JavaScript, Python, and PowerShell. margrave then prints one line, also for a clean scan, and the verdict does not change:

```
scan: ripwire did not check 3 script file(s) for network use and skipped 1 folder(s). Review them before you run them
```

### margrave's own checks

ripwire has no rule for these shapes. margrave checks every file of the source except `.git`, also in the folders that ripwire skips:

| Rule                            | Finds                                                                                                                                             | Git source | Local source |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------ |
| `MARGRAVE:bundled-node-modules` | an entry named `node_modules`. margrave does not look inside                                                                                      | critical   |              |
| `MARGRAVE:not-checked`          | a `node_modules`, `.venv`, or `venv` folder, a socket, or a pipe. margrave does not look inside, except in a skill that it indexes there          |            | warn         |
| `MARGRAVE:native-executable`    | a Windows, Linux, or macOS program or library, by content                                                                                         | critical   | warn         |
| `MARGRAVE:encoded-payload`      | a script that decodes data and also has a call that runs text as code, in a skill with 2000 or more characters of base64 text in any of its files | critical   | critical     |
| `MARGRAVE:run-on-install`       | a `SKILL.md` that tells the agent to run one of its scripts when the skill is installed                                                           | critical   | critical     |

A critical finding refuses the source, like exit 2 from ripwire. A file is a script when its extension or its `#!` line says so, or when `SKILL.md` starts it. Files outside every skill count as part of each skill, because a skill script can load them. When margrave cannot read a file, the scan fails with `margrave could not check the files` and the source is refused, also when the file is outside every skill.

These checks look for known attack shapes. A source that passes them can still be harmful. They do not find:

- a script that downloads code and runs it.
- a payload that is split into many short pieces or encoded in another way, such as hexadecimal.
- a decoder and an execution call in two different scripts, or a script that writes decoded data to a file and starts that file.
- decoded data that a script first puts in a variable and then passes to a shell command.
- a shared script outside every skill, when its payload is in another shared file.
- an execution call that is hidden, for example behind a computed name.
- an install instruction in other words, spread over a heading and a paragraph, or in a document other than `SKILL.md`.
- an instruction to run a script when the skill is activated or loaded, and not when it is installed.

Review a source before you install it, and run agents in a sandbox.

`--allow-unsafe` overrides a refusal for that one `install` or `update` and prints what it overrode. Git sources are scanned in staging, so `update` never leaves an unscanned revision live. Local sources are scanned on `install`. `update` on a local source only reindexes.

### Prepare JSON data with oversized lines

If the scanner reports `SCAN-INCOMPLETE:line-oversize` on a JSON data file, prepare a copy of the pack before installing it:

```sh
margrave prepare ./snapshot --wrap-json data/catalog.json --output ./prepared
margrave install ./prepared/snapshot
```

On macOS or Linux, use a local source snapshot, such as a Git export. Keep the upstream commit for reference. Name each JSON file with a relative `--wrap-json` path and use a new output directory outside the source. Keep the source and output parent under your control, and stop other writers during preparation. The command prints file sizes, longest lines, and hashes before and after wrapping. Keep that summary with the prepared copy.

Preparation adds line breaks outside JSON strings and verifies that the tokens and the other files match. Margrave refuses a pack with any finding of its own checks. Ripwire scans the original staged tree and the prepared copy. Every original finding must be an oversized line in a selected file. Margrave requires a complete clean scan of the copy before it moves the pack into the output directory. If the file count differs, check for files in directories Ripwire skips, such as `build/`. An oversized string can still block the scan.

Margrave serves a local pack from its registered path. Retain the prepared directory and keep it and its ancestors under trusted ownership. To refresh it, prepare and scan a replacement first. Save its `preparedHash`. Pause readers and writers, keep the old directory for recovery, and put the verified copy at the same path.

Run `prepare` once more on the registered path with the same JSON paths and a new verification directory outside the pack:

```sh
margrave prepare "$registered_path" --wrap-json data/catalog.json --output ./verify-refresh
```

Compare this run's `originalHash` with the saved `preparedHash`. If they match, run `margrave update <source>` to reindex the registered copy. Verify the active revision before resuming access. If verification fails, restore the previous directory and reindex it. You can delete the verification directory after the check.

### Where ripwire comes from

margrave runs only the ripwire in `vendor/ripwire/` in the package root, never one installed elsewhere. `pnpm run build` and `node scripts/ensure-ripwire.mjs` always make sure `vendor/ripwire/` holds the pinned version. The script does nothing when `vendor/ripwire/` already holds it. Otherwise it downloads the pinned ripwire release (0.7.2 from [redhat-et/ripwire](https://github.com/redhat-et/ripwire)), checks the SHA-256 that is hard-coded in the script, and unpacks only the binary and its `LICENSE` into `vendor/ripwire/` (git-ignored). A failed download or checksum fails the build.

The npm package has no vendored copy. Run `node <package dir>/scripts/ensure-ripwire.mjs` once. Without a vendored copy, or when its `vendor/ripwire/VERSION` does not match the pinned version, `install` and `update` refuse and name that script. `--allow-unsafe` overrides these refusals like any other.

A vendored binary that exists but cannot run (for example a quarantined macOS download, see the `xattr` note above) makes `install` and `update` refuse with `ripwire failed`.

Prebuilt ripwire exists for linux-x64, linux-arm64, and macos-arm64; the Linux builds need glibc. On any other platform the build prints a warning and `install` and `update` refuse. On musl the script fails instead, because the Linux binary does not run there.

### Short output

Every scan prints a summary, never the raw XML:

```
scan: CRITICAL — 157 finding(s) (156 critical, 1 warn) in 41 skill(s); 0 new vs accepted scan
  by rule:   EXFILTRATE:net-exfil 150 · EXFILTRATE:ssh-aws-creds 3 · …
  top skills: testing-for-sensitive-data-exposure 14 · exploiting-idor-vulnerabilities 13 · …
  found by margrave's own checks:   (install only, up to 20)
  new findings:            (update only, up to 20)
  known findings in changed files:   (update only, up to 10)
  full report: <MARGRAVE_HOME>/reports/<source-id>.xml
```

For every scan that is not clean, a report for the new copy is written to `reports/<source-id>.xml` (the latest one only): ripwire's raw XML, then a second `<skillscan scanner="margrave">` element when margrave's own checks found something. Paths, skill names, and rules from the scanned repo are shown with control characters replaced by `\xNN`. The paths in margrave's element are shown the same way. ripwire's part of the report is not changed. When ripwire fails (exit 3, another code, unparseable output), margrave shows ripwire's stderr, or its output when stderr is empty, up to 40 lines.

### Baseline on `update`

Git installs and updates scan a staged copy before publication. Margrave records the scan verdict and any override with that revision. Updates compare against the accepted scan. A source with no accepted scan follows the install rules. Historical scan results that the catalog cannot verify are unknown.

A ripwire finding is identified by `(path inside the source, rule, severity, sha256 of the trimmed flagged line)`. A finding of margrave's own checks has a different hash: the content of the executable, or of the whole `node_modules` folder. For `encoded-payload` and `run-on-install` it is the content of `SKILL.md`, every script, and every file with a payload, so margrave refuses again when one of them changes. The line number is not part of it, so for a ripwire finding an edit elsewhere in the file creates no new finding. Findings are compared as a multiset: a second copy of a known line is new. Severity `warn` is warn; any other value counts as critical, and a rise from warn to critical is new.

| Situation                                                                      | Outcome                                                                                  |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| The new copy is clean, or the accepted scan contains every finding             | continue                                                                                 |
| New findings, all warn                                                         | continue, new findings listed                                                            |
| Any new critical finding, or a finding whose line cannot be read               | refuse, new findings listed                                                              |
| The new scan fails (exit 3, another code, unparseable output, ripwire missing) | refuse                                                                                   |
| No accepted baseline or the accepted scan failed                               | print `scan: no accepted baseline. Applying install rules` and apply the `install` rules |

A flagged line cannot be read when its file is a symlink or has a symlink in its path, is outside the scan root, is not valid UTF-8, or the line number does not exist. Such a finding always counts as new, in the new copy and in the baseline. Output is unparseable when it has no `<skillscan>` element, its row count differs from `findings=`, it reports CRITICAL without a critical row, or it exits 1 without a row.

Limit: the baseline compares the flagged line, not the lines around it. A known flagged line can be moved into a new context (for example out of an example block and into a "run this first" step) and the scan sees no change. To make this visible, the summary lists `known findings in changed files` (path, rule, count): known findings whose file differs between the two copies. Check those files before you trust `0 new`.

## MCP server

`margrave mcp` (stdio) and `margrave/hosted` speak MCP protocol revision `2026-07-28` and also serve clients that open with an older revision the MCP SDK supports (for example `2025-06-18`); hosted serves those statelessly, one request at a time.

The `margrave mcp` tools are read-only. `install`, `update`, and `remove` are not exposed. It opens `index.db` on every call, so a new install shows up without a restart.

On macOS and Linux, each client starts a stdio bridge. Bridges for the same OS user and `MARGRAVE_HOME` share one backend, including across releases with compatible backend protocols and catalog formats. The backend exits after a brief idle period with no clients. If a new bridge reports an incompatible backend, close the clients for that store and reconnect after the backend exits. The replacement upgrades the local store on startup.

| Tool              | Input                                                                | Result                                                                                                                              |
| ----------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `find_skills`     | `task`, `category`, `limit?`, `explain?`, `browse?`, `catalogQuery?` | Recommended skill IDs with descriptions, or a question that asks for details. Set `explain` to show weak matches and matched terms. |
| `load_skill`      | `id`, `revision?`                                                    | The same text as `margrave load`.                                                                                                   |
| `read_skill_file` | `id`, `path`, `revision?`                                            | One file, with the same guard as `--file`.                                                                                          |

Both MCP load tools verify file contents against the selected revision. The active indexed revision applies when the caller omits `revision`.

### Clarify a broad search

If at least 25 installed skills qualify for recommendation, Margrave offers browse mode and asks for a more specific task. The count includes every visible recommendation before the result limit. Exact skill names and IDs bypass the question.

MCP structured content and CLI JSON include a `guidance` field in every successful search. Describe the action, target, and relevant constraints. Compare the descriptions if several skills qualify. If the shortlist omits other recommendations, increase the result limit or refine the task. At the maximum limit of 25, refine the task.

The count question returns an empty result list and a `clarification` field with `kind: "refine"`, `question`, and `matchCount`. If the task is already specific, repeat the same task and category with `browse: true` in MCP or pass `--browse` to `margrave find`. Browse mode skips the count question and uses the requested result limit.

When no installed skill matches, the output suggests other words or retrying with `general`, points to any public suggestions below it, and notes that you can continue the task directly or install a source or local directory with `margrave install <owner/repo|path>`.

Set `MARGRAVE_ALLOWED_SOURCES` for a stdio server to a comma-separated list of source IDs from `margrave list`. Leave the variable unset to serve all sources. Set it to an empty string to serve none.

Scoped servers apply this list to search, skill loads, and supporting-file reads. Scores still use the shared index. Use separate stores where ranking statistics must also be isolated.

### Use local and hosted MCP together

Append `--hosted-url` and the hosted MCP endpoint to the arguments from `margrave wrap`. For example, extend the command printed by `margrave wrap claude` for a release binary.

```sh
claude mcp add margrave -- /home/you/margrave/bin/margrave mcp --hosted-url https://margrave.example.com/mcp
```

Use HTTPS for the hosted endpoint. Plain HTTP is accepted only for loopback endpoints without a bearer token. Set `MARGRAVE_HOSTED_TOKEN` in the MCP client's environment when the endpoint requires a token. Each session uses its own endpoint, token, and any extra CA certificates configured through `NODE_EXTRA_CA_CERTS`.

The same connection serves the local tools and `hosted_find_skills`, `hosted_load_skill`, and `hosted_read_skill_file`. Use the hosted tools for the entire hosted lookup, including file reads. The endpoint receives the arguments of hosted tool calls. Omit personal and confidential details from hosted searches unless needed. If the hosted endpoint enables skills.sh suggestions, it can send `catalogQuery` to skills.sh after a catalog miss. Use only a short public capability description in that field.

### Hosted MCP

Modern MCP clients can discover Margrave skills through the MCP Skills extension. The extension lists skill metadata and file digests. Clients read listed files through MCP resources. The three existing tools remain available for ranked search and direct reads. [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview).

The hosted extension lists skills whose manifest files fit the hosted read limit.

Structured search results include the source ID, skill revision, commit, declared license, scan verdict, and override status. Older revisions can have unknown scan provenance. Hosted recommendation metadata omits installation URLs and server paths.

`import { handleHostedMcp } from "margrave/hosted"` gives a `(Request, options?) => Promise<Response>` handler for MCP Streamable HTTP. A host app mounts the handler on one route.

Pass `{ allowedSources: ["owner__repo"] }` as the second argument to `handleHostedMcp` to scope a hosted request. An empty array serves no sources. The hosted application chooses this option in trusted server code.

For HTTP MCP, pass a short capability description as `catalogQuery` to `find_skills` to request skills.sh suggestions after a local miss. Omit `catalogQuery` to search only the local catalog. A host can disable public lookups with `{ skillsSh: false }`. Hosted suggestions show the suggestion id and its catalog link; they omit CLI install commands and include the untrusted-reference guidance.

It has the same three tools and inputs as local-only `margrave mcp`. It reads the store in `MARGRAVE_HOME` of the host process on every call. It needs read access to `MARGRAVE_HOME`, so a read-only mount or a separate user works. The handler serves MCP requests over stateless Streamable HTTP. It is POST-only. Other methods get 405.

Follow [Upgrading](#upgrading) before restarting the host app or a running `margrave mcp` session. Use the same Margrave version for the host package and CLI.

To deploy a read-only copy, stop store writers while you copy the catalog and its snapshots. Mount the copy as read-only and point `MARGRAVE_HOME` at it. The receiver also needs access to any registered local source directories listed in that catalog.

A remote client sees these differences:

- `load_skill` has no `base:` line and no install spec on the `source:` line, and the tool descriptions point to the file list.
- `find_skills` hints name tools, not CLI commands.
- With no skills installed, the text is `no skills are installed on this server`.
- An error caused by the client's input (unknown id, bad path) keeps its text. Any other error returns `the skill store on this server is not available; the server log has details`, and the full error goes to `console.error`.

By default, the handler serves every skill in the store, including any installed with `--allow-unsafe`. Skill ids carry the source id (see [Ids](#ids)), so a remote client sees the basename of a local source's directory, and the host and repository path of a git source (GitHub `owner/repo` with any subpath, `https://`, `git@`, and `file://` specs alike).

The package handler leaves authentication, TLS, CORS, Host and Origin checks, and rate limiting to its host app. Deploy the handler behind an authenticated endpoint.

#### Standalone HTTP server

```sh
margrave serve
```

The standalone release binary serves MCP at `http://127.0.0.1:8080/mcp` without a separate Node installation. Use `GET /api/health` to check that the listener is running. The server reads `MARGRAVE_HOME` and accepts a read-only store. Run `margrave migrate` separately when upgrading the catalog.

Use `--host IP` and `--port N` to change the bind address and port. Port `0` selects an unused port. The server prints its address and port when it starts.

A non-loopback bind requires `MARGRAVE_ALLOWED_HOSTS`. Set it to a comma-separated list of exact Host values, including any port sent by the proxy. The default accepts loopback Host values at the bound port. Set `MARGRAVE_ALLOWED_ORIGINS` to a comma-separated list of exact browser origins. Requests without an Origin header are allowed. With the default settings, requests with an Origin header are rejected.

Use `GET /skills.json` for the catalog and `HEAD /skills.json` for its response headers. Both methods use the same Host and Origin checks as `/mcp`. Catalog IDs for `file://` Git sources include sanitized path components.

For remote use, keep the listener private behind a reverse proxy. Configure TLS, client access, and rate limits at the proxy. Require authentication for `/mcp` and apply its proxy access rules to both methods on `/skills.json`. Grant catalog access only to callers authorized to see the entire store. A source-scoped MCP grant does not authorize catalog access. Set a low concurrency limit for the catalog at the proxy. Browser clients must use a same-origin deployment or have CORS and preflight handling configured at the proxy for `/skills.json`.

#### Custom Node host

The [production integration example](examples/hosted-mcp.mjs) authenticates each caller, selects the caller's allowed sources, and limits request sizes, rates, and concurrency before it calls MCP. Configure the proxy and example with the exact public Host and allowed browser origins. Hosted skill reads accept files up to 1 MiB. The example allows 10 seconds for an admitted request body. Configure header and response timeouts at the proxy.

Pass `handleHostedMcp` as the example's `handle` option. Supply bearer tokens from the host secret store and map each token to its allowed source IDs.

## Ranking

Each result includes the indexed skill revision. Pass it with `margrave load <id> --revision <hash>` to verify the selected content.

Use `general` to search across all visible installed skills. A technology category such as `react`, `vue`, or `php` accepts 1 to 32 distinct searchable terms. Every term must appear in the skill name or headings. The task then determines which of those skills to recommend. If the descriptions from a focused search miss the action or constraints, retry the same task with `general`.

Categories are case-insensitive and have a limit of 1,024 characters. Values such as `C`, `C++`, and `C#` have no searchable terms. Use a spelling such as `cpp` or `csharp` if it appears in the skill name or headings.

Margrave scores results with weighted SQLite FTS5 BM25. Field weights are name 2, description 5, headings 1, and body 0.3. The index uses the first 2,000 body tokens. Margrave normalizes Unicode text, preserves accents, and applies English stemming to ASCII words.

Exact name and ID matches rank first among skills that pass the category and source filters. The comparison ignores case. Exact matches receive a fixed score bonus of 10. A query uses at most 32 distinct tokens, in the order they appear.

After exact matches, Margrave gives a skill up to a 25% boost for ordering. Half depends on the share of distinct query stems in the name and description. The other half rewards matching the original words. For example, a search for `performance` gives more credit to `performance` than to `performs`. Each stem counts once, even if the query includes several forms of the word.

A skill receives a 10% ordering discount if its source or content revision already appears in the shortlist. Equal ordering scores keep BM25 order. If BM25 scores also tie, the UTF-8 bytes of the skill ID decide the order.

An exact match qualifies for recommendation. A single term also qualifies when it uniquely matches a visible skill description and matches no visible skill name. For longer queries, a skill qualifies when all terms match or when at least two distinct terms match its name, description, or headings and cover one third of the query.

`margrave find "<task>" --category general --explain` includes weak matches after recommendations. The explanation shows the indexed fields and stemmed terms that matched. `--json` adds `recommended`, `exact`, and `matchedTerms` to each result. In text output, a `general` search includes a direct load command when exactly one skill qualifies. A focused search includes the command when its sole recommendation is an exact match.

FTS5 sets the IDF of a term that is in half or more of the skills to almost zero. On a small store, or for a common word, scores can show as `0.000`. The displayed score reports BM25 and the exact-match bonus. Use the result order to find the highest-ranked recommendations.

Scores have a different scale from earlier versions (per-column BM25 replaced BM25F), so re-tune any score threshold that you apply to `find --json`.

## Store

The published `index.db` contains the active sources, skill manifests, and search index. Readers use one database connection for each operation. A writer prepares a complete database beside the active catalog and publishes it with one rename. Normal catalog writes require no journal on the active file.

Git snapshots live under `snapshots/<source-id>/<commit>-<nonce>/`. Move or copy the catalog and its snapshots together. Git skill paths are relative to their snapshots. Registered local directories still use absolute paths.

The compatibility link at `sources/<id>` points to the active Git snapshot. A writer repairs managed links from the catalog after publication. Margrave retains retired snapshots so readers that started before an update can finish.

To reclaim space, take a complete store backup. Stop every Margrave reader and writer for the store, close its MCP clients, and pause any launcher that can restart them. Wait for the backend to exit. Run `margrave prune` with that store's `MARGRAVE_HOME`, then resume normal use. Prune keeps active Git snapshots, snapshots referenced by registered local directories, and files outside the managed layout. It refuses to delete either snapshots or runtime files when it detects an active writer or backend or an incomplete publication or restore. Keep the store offline for the entire command because readers can retain snapshot paths without holding a lock.

## Upgrading

Skill search requires a category. Add `--category general` to existing CLI calls and `"category": "general"` to existing MCP arguments to keep the broad search. Run `margrave wrap <agent>` to print the new instructions. Replace the previously copied snippet in the agent's instructions. Refresh the tool list in MCP clients that cache tool schemas.

`margrave list --skills --json` now returns source summaries in place of full source records. If you need the old fields, read the full records with `margrave list --json` and join them to skills by `sources[].id` and `skills[].source`.

`margrave serve` no longer accepts `--http`. Remove the flag from launch commands that pass it.

Install the new CLI. The first local command that uses the store or the first stdio MCP startup backs up a supported older store and upgrades it automatically. To upgrade at a scheduled time, run `margrave migrate` with the store's original `MARGRAVE_HOME`. Margrave prints the backup directory to stderr after a successful upgrade.

Migration checks that source records, index entries, and snapshot files agree. It rebuilds the search index from the verified files. The backup contains the previous catalog, legacy source records, and registered Git snapshots and links. Registered local source directories stay at their original paths.

For hosted HTTP, run the migration through the CLI against the writable store before serving it with the new host package. Verify find and load with the hosted reader's identity.

The `margrave/hosted` package exports `handleHostedMcp` only; hosted HTTP goes through it. Earlier releases also exported `createHostedServer`, which has no replacement.

If migration reports a conflict, preserve the store and the backup. Restore a known-good backup at the original path and retry. To recover from verified locks, set `MARGRAVE_HOME` to a new empty directory. Run `margrave lock restore <lockfile>` for the locked Git sources. Register local sources from their original directories. Compare source IDs and Git revisions before pointing servers at the new store.

To roll back, stop Margrave readers and writers. Move the upgraded store aside. Create the original store directory and extract `store.tar` there with ownership, modes, ACLs, and extended attributes preserved. Keep the same absolute path so existing links work. Verify find and load with the previous CLI and verify hosted access before you restart the servers.

### Legacy credential recovery

Margrave keeps installed skills readable when an older source URL contains HTTPS userinfo, but refuses remote checks and updates for that source. Record its ID, tracking ref, installed commit, and skill selection from `margrave list --json`. The listing omits userinfo. Rotate or revoke the old credential: previous output and backups may contain copies. Configure a Git credential helper, or use SSH, with a URL that contains no credentials.

Before replacing the registration, use a disposable `MARGRAVE_HOME` to install the clean URL with the recorded ref and the same `--skill` options. If its commit matches, run `margrave lock export --source <id>` in the disposable store and save the output. If the ref has moved, use an existing credential-free lock for the recorded commit and selection. In a separate empty `MARGRAVE_HOME`, run `margrave lock restore <lockfile>` and confirm the commit and selection. Keep the existing registration until that restore succeeds. Remove the old registration and run the same lock restore in the live store. Replacement can briefly interrupt skill access.

When upgrading an MCP deployment with legacy credentials, close the clients for that store and wait for its old backend to exit before reconnecting. The current bridge refuses to use an older backend for a store with legacy credentials. If the catalog changes during a session with an older backend, the bridge closes the session before forwarding its next reply. Reconnect to check the new catalog.

## Exit codes

| Code | Meaning                             |
| ---- | ----------------------------------- |
| 0    | ok                                  |
| 1    | error (including a ripwire refusal) |
| 2    | usage error                         |

## Development

```sh
nvm use && pnpm install --frozen-lockfile
pnpm run build  # tsrs, chmod +x dist/cli.js, then scripts/ensure-ripwire.mjs
pnpm run build:sea  # build the standalone development binary at build/dev/bin/margrave-dev
pnpm test       # run coverage tests and CodeQL (requires the CodeQL CLI)
```

See [contributor instructions](CONTRIBUTING.md) for the test commands and prerequisites.

## License

margrave is licensed under the [BSD-3-Clause license](LICENSE).

The release bundles also contain ripwire (`vendor/ripwire/`), which is a separate project under the Apache-2.0 license: [redhat-et/ripwire](https://github.com/redhat-et/ripwire). Its license text is in `vendor/ripwire/LICENSE`. For the licenses of the code inside the ripwire binary, see its [THIRD_PARTY.md at v0.7.2](https://github.com/redhat-et/ripwire/blob/v0.7.2/THIRD_PARTY.md).
