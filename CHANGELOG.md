# Changelog

Every release of margrave, newest first. Each section holds the changelog fragments that the release shipped, and the release workflow writes it. Changes that no release has shipped yet are in `changelog/` and not here.

## 0.8.0 - 2026-12-16

### Security

- New HTTPS source URLs with user information are refused, and remote operations on old records that carry credentials are blocked while their installed skills stay readable. User information is hidden in public source metadata.
- Errors about invalid legacy source records are fixed texts or an array position, never the input or the message of the parser.
- Malformed HTTPS spellings are rejected before the submitted source is reported, and a schema 2 migration error no longer shows parser details in CLI and MCP diagnostics.
- The server log holds the catalog diagnostic while the client gets a generic response, so malformed records cannot leak credentials or control characters.
- Maintenance keeps live snapshot references, refuses inconsistent catalogs, and stops an older MCP session from forwarding after a new catalog is published.
- A malformed HTTPS source input still gets an actionable error, but the submitted value is no longer printed.
- An invalid catalog row is reported by its position and a fixed reason, never with the contents of the record.

### Features

- An offline prune removes retired snapshots and idle MCP runtime directories after it validates the catalog, the staging ownership, and both runtime paths, while it holds the writer lock.

### Improvements

- CLI and MCP results carry consistent description excerpts, cut after ranking and without breaking Unicode. The full description stays available through load.
- Search does less work for dense and filtered matches, while it keeps exact hits, scoped recommendations, and full explanations.
- Search skips weak candidates and favours skills that contain the original query words. A search for performance now favours that term over performs.
- Supporting files are hashed in bounded chunks, with the same file validation that loads use.

### Fixes

- Margrave falls back to the short runtime path when its private directory cannot be probed, and stored manifests and revision types are validated where they are read.
- Frontmatter parsing works with YAML 3, which dropped the default export.
- Catalog manifests are validated before MCP resources are built from them. Corrupt records are skipped in listings and never shown in diagnostics.

### Chores

- Dependencies are updated to newer versions.
- Tests wait for real lock contention and inspect the publication evidence before a reindex replaces it.
- The bundled ripwire is 0.7.2 for every supported platform.
- Tests assert the reason and the row reference of invalid catalog records across CLI commands.
- The docs record the origin of the version-only greeting, and tests cover local initialization and the hybrid rejection for both historical version strings.
- The contributing guide shows a temporary compile cache for local test runs without coverage.
- Mutation containers run without the capabilities that bypass directory permissions, so the prune permission tests see the same failures with root and non-root images.
- CI lints the workflows with actionlint, pinned to an archive whose signed build provenance and checksum are verified first.
- CLI install, MCP runtime, and skill formatting code move behind their own entry points, and the mutation targets map them.
- Tests reuse the stateless MCP client, the prepared legacy store fixture, and one backup verifier helper.
- Frontmatter parsing calls the YAML parser through its typed export, and pending-restore validation sits with the other lockfile format checks.
- The contributing guide points Node setup at the pinned version file and describes the release-age check of the pnpm workspace.
- A formatting problem in the scan code is fixed, so the format check passes again.

## 0.7.0 - 2026-12-12

### Features

- Stdio clients of the same store share one local backend process, with session settings kept independent, and each client can opt into hosted skill search and reads over Streamable HTTP.

### Improvements

- MCP clients that are compatible with each other stay on one backend, because the IPC and catalog formats are negotiated independently of the release version. Hosted TLS trust is scoped to each session.

### Fixes

- Cached mutation results are dropped when the source changes.

### Chores

- Dependency scan warnings are resolved, and socket framing and hosted transport setup move into their own units.
- The MCP validation tests allow for slow startup on a shared machine, within a bounded deadline.
- The simulated package version in the MCP tests comes from the test module, not from child process arguments.
- Tests cover complete critical and preparation scan reports.
- More modules are mapped to the tests that exercise them in the mutation gate.
- Backend mutation tests run in a local container, and a timed-out test fails the mutation run.
- The lockfile records the currently resolved versions of the existing dependencies.
- Tests cover hosted tool forwarding, its errors and metadata, and session options that come from the environment.
- Tests cover approval receipts, pending restore records, and the preservation and cleanup of atomic writes.
- Tests cover socket framing limits, hosted authentication, cancellation, deadline recovery, and close ordering.
- Tests cover that scan approvals survive an incomplete and a refetched restore.
- Tests cover JSON preparation, scanner failures, ACLs, ownership checks, and changes between an inspection and the open.
- Tests cover scan approval fingerprints, report retention, acceptance, and refusal when the evidence is incomplete.
- Tests cover result limits, source diversity, frontend guidance, and invalid scan approval fingerprints.
- Tests cover repository aliases, tracked revisions, concurrent publication, and git checkout verification.
- The pinned Node is 26.15.0.

## 0.6.5 - 2026-12-11

### Chores

- Dependencies are updated to newer versions.
- The bundled ripwire is 0.7.1 for every supported platform.

## 0.6.4 - 2026-12-08

### Improvements

- Search weights the description of a skill above its name.

### Chores

- Dependencies are updated to newer versions.

## 0.6.3 - 2026-12-06

### Improvements

- Search gives task-specific matches more weight and shows close alternatives from different sources. The guidance helps an agent refine or browse its search.
- A search that reaches the result cap gets a refinement hint, a load hint goes only to a sole exact match, and copied revisions are discounted.

## 0.6.2 - 2026-12-06

### Improvements

- The installed skills of a git source stay on one repository pin, and their updates are published together. The skill catalog shows bundle membership.

## 0.6.1 - 2026-12-06

### Security

- A lock restore can accept a scan finding only for exactly one staged commit, with its bytes, the scanner version, and every finding in the report. The approval does not carry over to another revision.
- The first scan report is kept for each fingerprint, approvals survive an interrupted restore, and invalid XML character references are rejected.
- Permissions are checked before a prepared pack or its staging directory is used, and the docs say how to check the replacement hash before reindexing.

### Features

- A prepared pack can hold JSON data with very long lines. The data is wrapped in a separate staged copy, verified, and scanned before the normal installer sees it.

## 0.6.0 - 2026-12-02

### Security

- Margrave runs only its vendored ripwire and no longer falls back to a ripwire on the PATH. Without a vendored copy of the pinned version, install and update refuse and name the script that fetches it.

### Chores

- The vendored ripwire is 0.7.0.
- The operand-order rewrite is listed in the file that git blame and GitHub skip.
- A test pins that margrave never runs a ripwire from the PATH, and the refusals that name the fetch script say how to recover.
- The linter requires yoda conditions, and the comparisons are rewritten by the rule's own fixer. Only the operand order changed.
- Wording in the README, the contributing guide, and the security policy is tightened. Nothing changes in behaviour.

## 0.5.0 - 2026-11-30

### Security

- Install, update, and lock restore refuse a source that holds a directory or a file which exists but cannot be read, and the tree hash brackets the whole scan.

### Improvements

- margrave serve is the HTTP server by default and no longer takes the --http flag. The upgrade notes say so, and the margrave/hosted package exports handleHostedMcp only.

### Chores

- knip and tsrs are updated, and exports that nothing in the source uses are removed.
- One helper each for syncing a path, hashing bytes, naming the snapshot directory, and a missing-tolerant lstat replaces copies across the catalog, the snapshots, the safety scan, and the migration backup.

## 0.4.1 - 2026-11-27

### Chores

- The git test mock returns a process object of the expected type.
- The mutation cache stamp covers every configuration file name that Stryker discovers, and a test pins the order of the stamp and report handling.
- The migration backup tests get ten seconds, so that they finish on a loaded machine while a hanging mutant still fails.
- The mutation cache keeps a stamp only together with the report of the same input set, and the stamp covers the mutation configuration.
- The mutation gate covers every source file with per-test and per-mutant timeouts, and equivalent mutants are no longer generated where a change cannot be observed.
- Mutation testing reuses the results of a target whose source and test inputs are unchanged, instead of running every mutant again.
- The migration recovery tests get ten seconds to finish their fixture setup under load.
- The lock restore test that hashes files gets time to finish before the mutation runner times out.
- The skill lookup and MCP Skills mutation targets get the same timeout allowance as the lock target.
- The mutation run lists the failed source files at its end, also when a run aborts.
- The compiler's standard library is limited to ES2024, so that Node supplies the Fetch and Web Streams types. Redundant type assertions are gone.

## 0.4.0 - 2026-11-24

### Improvements

- An oversized category, or more than 32 distinct search terms, is rejected before tokenization. The docs say how to replace copied agent instructions, and the CLI help names the public catalog opt-in.
- A search that is scoped to a source only considers that source's rows, and a bare skill name is looked up through the existing name index.
- A skill search names a category, which narrows it with skill names and headings. The general category keeps the broad search, and the CLI and MCP input and the docs say so.

### Chores

- Dependency updates skip the linter until the type-check backend that supports its newer version is adopted.
- The linter is held at oxlint 1.94.0, because 1.95.0 turns on a rule that the pinned type-check backend does not implement.

## 0.3.5 - 2026-11-22

### Features

- The standalone server serves the skill catalog over HTTP, with the same response that the CLI prints for the skill inventory and without private installation metadata.

### Chores

- The docs explain the CLI catalog upgrade and the proxy setup, and tests cover refused requests and raw HEAD responses.

## 0.3.4 - 2026-11-22

### Features

- The JSON list of skills carries the catalog source id of every skill, so a consumer can match skills to their installed sources directly.
- Each release publishes Margrave container images to GHCR for amd64 and arm64. They are built from the tested Linux bundles, with matching Debian sources.

### Fixes

- A retried container publish verifies the release bundles that it reads and keeps the version tag of the previous latest image, so a rebuild cannot replace the tag that matches it.

### Chores

- A push to master runs the tests once, as the gate of the release workflow, instead of in two workflows.

## 0.3.3 - 2026-11-22

### Security

- CI logs of the macOS signing job no longer show the local account path.

### Features

- The standalone binary can serve hosted MCP over HTTP itself, without Node on the machine, and it reads the skill store without migrating it.

### Chores

- Tests cover wildcard and IPv6 listeners, and that incomplete headers and a stalled body time out while the listener keeps serving.
- The release smoke test fails when the standalone HTTP server exits early, returns an error, or needs a forced stop.

## 0.3.2 - 2026-11-22

### Security

- The hosted handler reads its source allowlist directly, so inherited and non-enumerable allowlists keep their scope.

### Features

- A hosted MCP caller can opt in to skills.sh suggestions per call after a local miss, and the host can still opt out entirely.
- Hosted MCP results carry skills.sh links with reference guidance for skills that are not installed.

### Improvements

- When a search matches many competing skills, margrave asks for more detail, for example the frontend framework, instead of listing them all. Browsing on purpose stays possible from the CLI and over MCP.
- Margrave asks to refine a search when it has 25 or more recommendations before the result limit, and successful CLI and MCP responses carry the same follow-up guidance.

## 0.3.1 - 2026-11-22

### Security

- The ripwire installer no longer writes the downloaded archive to a temporary file. It feeds the archive to tar after its pinned SHA-256 digest passes.

### Fixes

- When tar cannot be started, the ripwire installer reports the launch error, for example a missing tar executable, and still fails.

### Chores

- Every CLI child that a test starts runs in the isolated test home.
- Unit and mutation tests get a private home directory, so they can no longer touch the real skill store of the account.
- Tests assert that a skill scan closes the file handle it opened and that the inventory rejects a FIFO before opening it.
- Mutation testing runs four workers by default instead of two.
- The spawn helper copies the environment object, so the coverage settings that Node attaches no longer change the object that the regression test inspects.

## 0.3.0 - 2026-11-21

### Security

- File reads over hosted MCP are limited in size. The repository ships a loopback example and a production handler with authentication, scoped access, and admission limits.
- A hosted request body that is not complete after ten seconds is cancelled and its slot is released without forwarding partial data. All three tools work on every older protocol revision that the pinned SDK supports.
- A public catalog lookup sends a separate query and never the task text, and it runs only when the caller opted in after a local miss.
- Margrave records which scan accepted a skill revision and verifies indexed files on every MCP read. A git source that drifted is recovered from the exact commit that the lockfile holds.
- Backup members are verified through checked handles in a separate process, staged file handles are verified before hashing, and recovery works from the verified archive bytes.

### Features

- Margrave serves the MCP Skills extension, so an agent can discover skills through standard manifests and resources. CLI JSON and MCP results share the same structured provenance.
- A source can be installed with a selection of its skills. The selection survives updates and a lock restore, and catalog suggestions know what is selected.
- The local CLI and the stdio server back up and upgrade a supported older store on first use, and they verify an interrupted upgrade before they retry it. Hosted stores keep the explicit migrate command, and the docs say how to roll back.

### Improvements

- Source records and skill rows live in one SQLite catalog that is published atomically and can be recovered after an interruption, with a verified migration from the previous store format.

### Fixes

- Search keeps Unicode terms as they are and recommends a skill whose description uniquely matches.
- A retried lock restore makes its snapshot durable before the catalog is published, so an interrupted sync leaves the catalog unpublished until the retry succeeds.

### Chores

- The docs say how to recover a legacy store from a known-good backup or a clean store, how to keep the original sources, and which request deadlines and proxy timeouts apply.
- Duplicate imports in the scan module are merged.
- Tests stop a writer around catalog publication and cleanup and check that readers keep the committed view.
- The search benchmark counts each relevant skill among the top five results, not only the first.
- Margrave requires Node 26 for the package and for a source build, and the standalone executable embeds that version.
- The contributing guide states what a release that changes the store format must bring: a tested migration, a rollback, and an upgrade test from a populated store of the previous format.
- Mutation testing runs StrykerJS against the search ranking with the existing tests and writes a local HTML report. It is opt-in.
- Tests cover catalog ownership, retry deadlines, publication, and the exact SQLite reads and rows.
- Tests cover file reads at their bounds, short reads, nonblocking FIFO access, and handle cleanup.
- Tests cover git source specifications and refs, the exact subprocess arguments, and failure causes.
- Tests cover that unsupported HTTP methods return their exact error without opening a server.
- Tests cover local and git selection, duplicate preflight, strict staged reads, and rejected updates.
- Tests cover read-only probes, journal races and ownership, and writer retries of the legacy catalog.
- Tests cover lockfile parsing, the stable order of the inventory, and the verification of installed snapshots.
- Tests cover lock restore recovery, independent snapshots, database handle cleanup, and concurrent publication.
- Tests cover the advertised tool schema, revision validation, drift, handle closure, and the stdio allowlists of the MCP server.
- Tests cover pagination, resource paths, hosted scope, revision drift, and safe errors of the MCP Skills extension.
- Tests cover archive parsing, file identity, owner checks, reuse of an incomplete backup, and durable publication of a migration backup.
- Tests cover archive extraction, prepared records, journal disappearance and ownership, and release of the SQLite lock during migration recovery.
- Tests cover how the scan policy handles reported files, accepted baselines, diagnostics, and inventory hashes.
- Tests cover scanner subprocess results, version ordering, and the report parser of the safety runner.
- Tests cover Markdown parsing, traversal order, symlink cycles, and manifest failures in the scanner.
- Tests cover the catalog suggestions: their input, source precedence, and metadata, and the fallback when a request or its parsing fails.
- Tests cover ranking evidence, scoped resolution, snapshot paths, revision-bound reads, and the exact output of skill lookup and loading.
- Tests cover path guards, stage ownership and writer release, alias repair, catalog publication, and source scanning.
- Tests cover source selection and listing, git tracking and local drift, and reindex publication.
- Tests cover concurrent catalog transitions, legacy source identity and rows, and staged publication during source migration.
- Tests cover atomic writes, filesystem errors, source records, and scan record validation.
- Tests cover the remaining text and agent-wrapper behaviour that mutation testing flagged.
- Every production source file is a registered mutation target, and the gate fails when any generated mutant survives.
- Tests cover real SQLite schemas, reader closure, and the evidence and races of catalog publication.
- Tests cover staged lock restores, refused scans and their retry, and snapshot drift.
- Tests cover backup verification, staging, and recovery on both macOS and Linux.
- Tests cover the accepted shapes of a pending-restore marker and the handling of malformed and competing markers.
- Tests cover scan-root containment, snapshot moves, and the sync order and cleanup of files and directories.
- Tests cover each simulated extraction failure in recovery, and that staged scan faults reach the strict scan.
- Directory ACL collection and PAX parsing move into a module of their own.
- The aislop scan findings are fixed: a transitive dependency is updated and CLI, source, and store code are separated into their own modules.
- The mutation target table moves out of the runner, and a long comment on older MCP clients is shortened.
- The mutation run also exercises the backup verifier cases.
- The scanner version timeout test fails only on a real timeout, not on how fast the child starts.
- The mutation sandbox contains the release test fixtures.
- Each extracted module has its own test file.
- Stdio tests pass the active mutation identifier to the children they start.
- Resource and logging options apply to every mutation target, and the command help explains both modes.
- The scanner and the file access module are part of the default mutation run, each with its own report.
- The git source module is part of the mutation gate.
- The hosted HTTP wrapper is part of the mutation gate with its own results.
- The lockfile format module is part of the mutation gate.
- The MCP Skills adapter is part of the mutation gate with its own report.
- The scan policy is part of the default mutation gate, with its own report.
- The safety runner is part of the default mutation gate.
- The catalog search is part of the default mutation gate.
- Skill lookup and loading are part of the mutation gate.
- The store file module is part of the mutation gate.
- The mutation run of the search ranking fails when a mutant survives.
- pnpm test also runs local CodeQL scans of the JavaScript, the TypeScript, and the workflows, and it fails on each finding.
- One mutation command runs every registered target and fails when a test leaves a mutant alive.
- The search ranking tests cover the documented ranking weights, token filtering, and the evidence boundaries of a recommendation.

## 0.2.1 - 2026-11-19

### Fixes

- Hosted MCP clients that open with an older protocol revision are served as well, one request at a time.
- Local agent hosts that still open with an older MCP protocol revision can start margrave mcp again. The stdio server serves the revision that the client asked for.

## 0.2.0 - 2026-11-19

### Security

- Ranked search, skill loads, and file reads over MCP are limited to the configured sources.
- A lock restore checks each source alias under the writer lock before it accepts an existing source, and it recreates a missing snapshot link.

### Features

- A lockfile records the installed commits and skill revisions of git sources, and margrave restores a catalog from it after it verifies every source.
- When an installed search finds nothing to recommend, margrave can suggest matching skills from skills.sh together with the commands that install them. The catalog fallback is opt-in.
- Every file of a skill directory is versioned, not only the skill's main file. An update reports when a supporting file changed, and reads verify the selected revision.

### Improvements

- A search with weak evidence recommends nothing instead of guessing, and matches on individual fields can be requested.
- A source check reports drift between the installed copy and the tracked commit without writing to the store, and it keeps branches and tags apart.
- margrave speaks the current MCP protocol on stdio and on stateless HTTP, with the ranked tools and the scoped access on both transports.
- An update of a git source is published as a verified snapshot that is bound to one commit, and a failed write rolls back to the previous copy.

### Fixes

- The schema version and the table counts of the index are read together, so a first install that runs at the same time cannot make a valid index look foreign.
- margrave requires the current store format and refuses an older one unchanged, instead of migrating it.

### Chores

- Tests again cover CLI reporting, pinned reads, races between git sources, and the publication and recovery of lockfiles.
- The release smoke test reads the packaged version through MCP discovery and includes the reply when the check fails.
- A source check reports no change when it skips an invalid skill beside a valid one.

## 0.1.5 - 2026-11-19

### Improvements

- The standalone executable is smaller, because nonessential native symbols are stripped before signing.

### Chores

- A standalone build from a checkout gets its own command name and a dirty version suffix, so it runs beside a release installation.
- The unused-code check knows that the standalone build uses the strip command of the system.
- The source install instructions verify the install by the path of the installed executable, before its directory is on the PATH.

## 0.1.4 - 2026-11-19

### Features

- margrave version, --version, and -v print the version. It resolves the same way from a source build, the npm package, and the release bundle.

## 0.1.3 - 2026-11-18

### Security

- The macOS signing job refuses a bundle whose ripwire is a symlink or not a regular file, and its errors name an expired, revoked, or untrusted certificate as causes.
- The ripwire in the macOS bundle is signed with a Developer ID and notarized by Apple, so a browser download no longer trips Gatekeeper.
- The notarize workflow requires the exact path of the build workflow, not a path that merely starts with it.
- The macOS signing job runs on a dedicated self-hosted runner with a system-only PATH, and it holds the key material for less time.
- The signing job calls notarytool by its root-owned path instead of through xcrun, and the docs say that the smoke test runs the signed binaries on the signing machine as its user.
- The notarize workflow runs only for the build workflow, so only that workflow's artifact can reach the API key.

### Features

- pnpm run build:sea builds margrave as one standalone executable with Node embedded. The pinned Node is 26.13.0, the runtime in the binary, and the npm package keeps working on Node 24 and later.
- Each release bundle carries margrave as one standalone binary together with ripwire and the license files. It needs neither Node nor a node_modules directory.

### Improvements

- A release is published right after signing, as a pre-release that is not yet the latest. A separate workflow waits for Apple's notarization and then makes it a normal release.

### Fixes

- When margrave runs as the standalone binary, margrave wrap names the binary in the agent configuration instead of a Node path that a Homebrew upgrade deletes.
- Text inside a code example of a skill keeps its body match in search without gaining heading weight.

### Chores

- The macOS binary carries only the two entitlements that its JavaScript engine needs under the hardened runtime. The ones that allow library injection are left out on purpose.
- The README example for margrave wrap shows the real location of the release binary.
- The README says that the release bundles and the Homebrew install need no Node, that the npm package needs Node 24 or newer, and how to upgrade from an earlier 0.1 install.
- The upgrade note names the real boundary, covers Homebrew installs, and gives its steps in a working order. The bundle smoke test checks more of the release.
- The macOS quarantine note asks for the bundled ripwire only, not for the whole bundle.
- The pinned Node is 26.13.1, the latest Node 26 LTS patch. The release binary embeds it.
- The index tests read a file's bytes and its inode through one handle.
- CI runs the test suite on Node 24 as well, the oldest version that the npm package supports.
- The workflow linter knows the signing runner's label.
- The contributing guide says that the signing job signs and that Apple notarizes.

## 0.1.2 - 2026-11-18

### Security

- Files are checked and read through one file handle that never follows a symlink, so a path cannot be swapped between the check and the read.
- An index file written by another program is refused and left unchanged, and SQLite errors are named, corrupt files included.
- The CLI removes terminal control sequences from everything it writes to stderr, including raw errors and git output.

### Improvements

- The skill index is a SQLite database instead of a JSON file that every call parsed in full, so a search stays fast as the store grows: about 8 ms instead of 1.8 s on a store of 8,180 skills.

### Fixes

- Two first-time installs into an empty store no longer lose skills. The index is initialized in place under the write lock.
- margrave never deletes the index on its own. A file that is not a margrave index stops every command with a message that says to move it aside and reindex.

### Chores

- The FIFO tests release their blocked reader afterwards, so a failing run still exits.

## 0.1.1 - 2026-11-18

### Security

- The pre-commit hook ends the tools' options before the staged file list, so a staged file whose name starts with a dash is not read as an option.
- Scan warnings escape control characters that come from a skill publisher's paths and names, so a crafted name cannot send escape sequences to the terminal.
- A skill that sits at the root of a git source no longer gives access to the clone's git metadata, which held the install URL with any embedded token and the operator's git name and email.
- Two dependencies of the coverage tool are moved to the versions that fix their published advisories.
- The scan runs the vendored, SHA-pinned ripwire whenever it exists, so an older ripwire on the PATH no longer gates installs.
- The ripwire version checks are harder to fool: a banner with another version number no longer passes, a pre-release counts as older, and the vendored binary runs only with its version stamp.

### Features

- A host application can serve the same three tools over HTTP with the margrave/hosted handler, a stateless handler that takes a request and returns a response.
- margrave keeps agent skills in one store that no agent loads by default. An agent asks for what it needs with margrave find, reads one skill with margrave load, or uses the same operations through the stdio MCP server. Sources are GitHub repositories in the skills.sh layout, git URLs, or local directories.

### Improvements

- An update of a source that needed the unsafe override at install is refused only for findings that the installed copy does not already have. Scans are summarized, and search uses the Porter stemmer.

### Fixes

- Search matches a base word with its inflected forms: analyze finds analyzing, policy finds policies, and image finds imaging.
- A git source installed without a ref now records the branch that the default resolved to at install time, so an update stays on that branch instead of following a default branch that switched.
- npm commands work again inside the repository. The guard that made npm refuse every command is gone, and the package manager field still pins pnpm.

### Chores

- Every push and pull request runs the checks in CI, CodeQL scans the code and the workflows, and every push to master publishes a release with one bundle per platform. Dependabot keeps the dependencies current.
- margrave is licensed under BSD-3-Clause, and the repository gains a security policy, a contributing guide, a code of conduct, and templates for issues and pull requests.
- The repository gains scripts for linting, formatting, type checking, and finding unused code.
- The build runs tsrs, the Rust port of the TypeScript compiler, and is about four times faster. The output is unchanged.
- The README says how an update treats a git source that was installed without a pinned ref, and names the ref option for pinning.
- The test run fails when coverage of the source drops below 100 percent.
- The build downloads the pinned ripwire release, checks its SHA-256, and vendors only the binary and its license. The scan uses the vendored copy when ripwire is not on the PATH.
- The code base is formatted with prettier. Nothing changes in behaviour.
- The formatting commit is listed in the file that git blame and GitHub skip.
- The README note on hosted skill ids also covers GitHub subpaths.
- The README says which parts of a source name a hosted MCP client sees in a skill id.
- margrave requires Node 27 and pins its alpha build. The README says how to install that build.
- The README note on hosted skill ids covers every form of git source, not only local file URLs.
- The bundle install steps say to create the bin directory and to put it on the PATH.
- The repository uses pnpm with a pnpm lockfile instead of npm.
- pnpm lint:fix applies the linter's automatic fixes.
- A pre-commit hook runs the linter's fixes and prettier on the staged files.
- The contributing guide describes pnpm lint:fix, the pre-commit hook, and the coverage report.
- The bundle staging no longer deletes a script that the production install never runs anyway.
- Four stricter TypeScript checks are on: implicit overrides, implicit returns, switch fallthrough, and unused locals.
- Seven type-aware lint rules are turned on as errors. None of them has a finding today.
- Log files, environment files, caches, and the local state of other tools are kept out of commits.
- The formatter skips the coverage directory.
- npm stops with an error inside the repository instead of installing it, so that only pnpm is used here.
- The linter runs type-aware rules and type checks over the source and the tests.
- Tests cover that git metadata is not served for a source whose skill sits at the repository root, and that an update removes it from an older install.
- CI uploads the test coverage to Coveralls, and the README shows the badge.
