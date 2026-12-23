# Changelog

Every release of margrave, newest first. Each entry links the commit that added its changelog fragment, and names an outside contributor when that can be shown safely. The release workflow writes it from the fragments the release shipped; changes that no release has shipped yet are in `changelog/` and not here.

## 0.9.0 - 2026-12-23

### Security

- [`40cd632`](https://github.com/valksor/margrave/commit/40cd632a1ced749ed87159a9e67601c11227b763) - `install`, `update`, `lock restore`, and `prepare` now also refuse a Git skill that has a bundled `node_modules` folder, a compiled program, an encoded payload that a script runs, or an instruction to run a script on installation. Local directories get a warning for the first two. Run `margrave update` to check installed Git sources.
- [`41c0229`](https://github.com/valksor/margrave/commit/41c02295aeab73ad68e7891b16a1d0c03f2f543c) - A Git source installed from a subpath now stores only that subpath. A skill that uses shared files elsewhere in its repository must be installed from a path that contains them. Run `margrave update` to apply this to installed sources.

### Improvements

- [`2d2336f`](https://github.com/valksor/margrave/commit/2d2336fc0c372c7ab7cec0f1391a2814086d184a) - `install`, `update`, and `lock restore` now print how many script files the scanner did not check for network use and how many folders it skipped, also when the scan is clean.
- [`34e4598`](https://github.com/valksor/margrave/commit/34e459811518ba5c019d33b3c96630312cf31c6a) - Public skill suggestions no longer show an install count or recommend a higher one, because anyone can inflate it. `margrave find --json` and the MCP `find_skills` result no longer contain `installs`.

### Chores

- [`b43f9f6`](https://github.com/valksor/margrave/commit/b43f9f68143f319bf225ff84df9e84244ca9fe14) - A single pnpm bump command, run from the shared bump package, updates every dependency and moves the pinned overrides to the newest release past the release-age window.

## 0.8.2 - 2026-12-19

### Improvements

- [`0216497`](https://github.com/valksor/margrave/commit/02164974cd3983c8e5326dc53a66bdaa4eec3b21) - Every changelog entry now links the commit that added its fragment, and the release notes carry the same links. Entries from outside contributors name the contributor after the link when that can be shown safely.
- [`febbd2d`](https://github.com/valksor/margrave/commit/febbd2dcbc542635973371f6f40f496687614c56) - Skill discovery now says when to search installed skills and when to skip. Public suggestions show their install count when available, explain that they are unverified, and no-match results suggest alternative wording, public suggestions, or continuing the task directly. Category search examples appear in the MCP input schema, CLI help, and category errors.

### Chores

- [`adc410b`](https://github.com/valksor/margrave/commit/adc410b5462ef85fb58022186a49739eaf0091d3) - Update the MCP SDK packages to 2.6.0. The MCP server now answers a request with invalid parameters with the standard Invalid params error instead of Internal error.
- [`9e5c086`](https://github.com/valksor/margrave/commit/9e5c08686cd57a586eb281939f6aa0c4dfccf03b) - Margrave's TypeScript build now targets ES2026.

## 0.8.1 - 2026-12-16

### Security

- [`2eae44c`](https://github.com/valksor/margrave/commit/2eae44c0e80e5c275574d68772426a2822d9ae47) - The changelog check refuses secrets, passwords in URLs, private keys, and home paths in a fragment and in CHANGELOG.md, and a security entry says only what is fixed.
- [`bb84a34`](https://github.com/valksor/margrave/commit/bb84a34da1fa2d6575b93c153f443707ae44768d) - Before a push, and again in CI, ripwire scans every Markdown file of the repository, and a file with injected instructions or an exfiltration command in it stops the push.

### Features

- [`1774511`](https://github.com/valksor/margrave/commit/1774511fed4bb9b17f8d20bfbee48f9e951f8137) - Each release adds its section to a CHANGELOG.md file in the repository, generated from the fragments it ships, and every release so far is already in it.

### Improvements

- [`0875899`](https://github.com/valksor/margrave/commit/087589927fe8c709632905284304e1b01e7eabb2) - The release notes of each release start with the changelog fragments it adds, grouped by type.

### Chores

- [`a718283`](https://github.com/valksor/margrave/commit/a71828378ca0055e8cf166f44f9d87c85d4903f6) - Each change adds a changelog fragment, and a check that CI runs fails a push to master or a pull request that changes the repository and adds none.

## 0.8.0 - 2026-12-16

### Security

- [`1ae63ea`](https://github.com/valksor/margrave/commit/1ae63eaf24587193194e3f48c998e9051172ed79) - Source URLs with embedded user information are refused, and Margrave's output and its public source metadata never show that information.
- [`efeb864`](https://github.com/valksor/margrave/commit/efeb8640adb2af9fe08d42aec2d60392650455d9) - Errors about invalid legacy source records are fixed texts or an array position.
- [`83a5db4`](https://github.com/valksor/margrave/commit/83a5db4445e6db23f0d581c0906ec8c7c8109e43) - Diagnostics for a malformed HTTPS source and for a schema 2 migration error show no parser details and not the submitted source.
- [`bc0ef75`](https://github.com/valksor/margrave/commit/bc0ef758d3bcb0e8989a46d22250201625bd2832) - The server log holds the catalog diagnostic while the client gets a generic response.
- [`7f3b8f2`](https://github.com/valksor/margrave/commit/7f3b8f27d526b44b21983607bff8799690816a4f) - Maintenance keeps live snapshot references, refuses inconsistent catalogs, and stops an older MCP session from forwarding after a new catalog is published.
- [`c23cd0f`](https://github.com/valksor/margrave/commit/c23cd0f75745b8ac3e1b98c457801eee60c1954b) - A malformed HTTPS source input gets an actionable error, and the submitted value is not printed.
- [`341f177`](https://github.com/valksor/margrave/commit/341f1776fb73446f04534b2b601672cbbed6af48) - An invalid catalog row is reported by its position and a fixed reason.

### Features

- [`bf87788`](https://github.com/valksor/margrave/commit/bf877883f35f20bbf3861fe75d24e2a4d2d020ba) - An offline prune removes retired snapshots and idle MCP runtime directories after it validates the catalog, the staging ownership, and both runtime paths, while it holds the writer lock.

### Improvements

- [`616766b`](https://github.com/valksor/margrave/commit/616766b58f2d4d5845303936f2c86568a609cfb9) - CLI and MCP results carry consistent description excerpts, cut after ranking and without breaking Unicode. The full description stays available through load.
- [`2976186`](https://github.com/valksor/margrave/commit/2976186c1b8f7607ee05f6368b1065590e1620ff) - Search does less work for dense and filtered matches, while it keeps exact hits, scoped recommendations, and full explanations.
- [`327a5a0`](https://github.com/valksor/margrave/commit/327a5a048856d89e0532a1d73e9c2429b157eff1) - Search skips weak candidates and favours skills that contain the original query words. A search for performance now favours that term over performs.
- [`edfa9c4`](https://github.com/valksor/margrave/commit/edfa9c421f2df3c1ae7fe1feee39bb5d7762d222) - Supporting files are hashed in bounded chunks, with the same file validation that loads use.

### Fixes

- [`bd20bd6`](https://github.com/valksor/margrave/commit/bd20bd690228cd36cc6c4b60f4b467019c147dc5) - Margrave falls back to the short runtime path when its private directory cannot be probed, and stored manifests and revision types are validated where they are read.
- [`e3e4440`](https://github.com/valksor/margrave/commit/e3e4440c53f435fdef3d2f03c438c56f78eed0f8) - Frontmatter parsing works with YAML 3, which dropped the default export.
- [`6ec5bd5`](https://github.com/valksor/margrave/commit/6ec5bd5e4520226a94dbc1717c7b8e16cd71e582) - Catalog manifests are validated before MCP resources are built from them. Corrupt records are skipped in listings and never shown in diagnostics.

### Chores

- [`a8a9aec`](https://github.com/valksor/margrave/commit/a8a9aecfefe87e49dd2585453e8284d4568a772c) - Dependencies are updated to newer versions.
- [`aaadf0c`](https://github.com/valksor/margrave/commit/aaadf0c08241f98144c40fcb1561a14666b0cfdf) - Tests wait for real lock contention and inspect the publication evidence before a reindex replaces it.
- [`0734a03`](https://github.com/valksor/margrave/commit/0734a03713fad6ca6ff8bf2ae5fecd85db0849ce) - The bundled ripwire is 0.7.2 for every supported platform.
- [`ec7e53e`](https://github.com/valksor/margrave/commit/ec7e53ee0b9c570e41d6412d2df9dd0b8a863713) - Tests assert the reason and the row reference of invalid catalog records across CLI commands.
- [`18be0d6`](https://github.com/valksor/margrave/commit/18be0d6cdea61d1633666d23a3e1d1f1e50c0921) - The docs record the origin of the version-only greeting, and tests cover local initialization and the hybrid rejection for both historical version strings.
- [`789f6e6`](https://github.com/valksor/margrave/commit/789f6e6f9b762b4ea43c92c5b1c8aa2003e7a53c) - The contributing guide shows a temporary compile cache for local test runs without coverage.
- [`8343d1e`](https://github.com/valksor/margrave/commit/8343d1e05a80ff48e8ea14b5502bc4f813878534) - Mutation containers run without the capabilities that bypass directory permissions, so the prune permission tests see the same failures with root and non-root images.
- [`4d58db0`](https://github.com/valksor/margrave/commit/4d58db0606223b23ce958889986f86bee5975295) - CI lints the workflows with actionlint, pinned to an archive whose signed build provenance and checksum are verified first.
- [`39e157a`](https://github.com/valksor/margrave/commit/39e157a1cd6d033d1a604befcbd0a881276425b2) - CLI install, MCP runtime, and skill formatting code move behind their own entry points, and the mutation targets map them.
- [`dbbef86`](https://github.com/valksor/margrave/commit/dbbef868bbd4593e318a10646a746f0c14092e22) - Tests reuse the stateless MCP client, the prepared legacy store fixture, and one backup verifier helper.
- [`ef09470`](https://github.com/valksor/margrave/commit/ef09470ca630af2ac7ddc2eafb1f769f4fa02eff) - Frontmatter parsing calls the YAML parser through its typed export, and pending-restore validation sits with the other lockfile format checks.
- [`50d4bf4`](https://github.com/valksor/margrave/commit/50d4bf4c12441b95e8702bd1e1d7b7d563d62055) - The contributing guide points Node setup at the pinned version file and describes the release-age check of the pnpm workspace.
- [`8cc75d1`](https://github.com/valksor/margrave/commit/8cc75d1b9142f832fe28993f7c93f9f95a537b29) - A formatting problem in the scan code is fixed, so the format check passes again.

## 0.7.0 - 2026-12-12

### Features

- [`51db05e`](https://github.com/valksor/margrave/commit/51db05e8e7b543ba9638ef988361941707516410) - Stdio clients of the same store share one local backend process, with session settings kept independent, and each client can opt into hosted skill search and reads over Streamable HTTP.

### Improvements

- [`fb0f08a`](https://github.com/valksor/margrave/commit/fb0f08a5d2c52227b6be064b14da44d2cf8fd0f7) - MCP clients that are compatible with each other stay on one backend, because the IPC and catalog formats are negotiated independently of the release version. Hosted TLS trust is scoped to each session.

### Fixes

- [`c5094d4`](https://github.com/valksor/margrave/commit/c5094d4532a53b6a6d100a0e179eaaead81e8a28) - Cached mutation results are dropped when the source changes.

### Chores

- [`ffe52fc`](https://github.com/valksor/margrave/commit/ffe52fce65851b0093a46ff8162f1d97a1f9d424) - Dependency scan warnings are resolved, and socket framing and hosted transport setup move into their own units.
- [`e629e11`](https://github.com/valksor/margrave/commit/e629e117d5bec7224f1b2e1cfd0eab9742036963) - The MCP validation tests allow for slow startup on a shared machine, within a bounded deadline.
- [`df1395e`](https://github.com/valksor/margrave/commit/df1395eaac2c99d854c37569f362944ae47df58f) - The simulated package version in the MCP tests comes from the test module, not from child process arguments.
- [`11f555a`](https://github.com/valksor/margrave/commit/11f555a4a9141aec4a5c4347221d0db48094a60c) - Tests cover complete critical and preparation scan reports.
- [`f75b5b5`](https://github.com/valksor/margrave/commit/f75b5b5526b29bf3f4212fe27477879313bceff5) - More modules are mapped to the tests that exercise them in the mutation gate.
- [`455f18b`](https://github.com/valksor/margrave/commit/455f18b29449eb9f7f5500d7de12749ab8e4f04b) - Backend mutation tests run in a local container, and a timed-out test fails the mutation run.
- [`df9fe73`](https://github.com/valksor/margrave/commit/df9fe734db11c77f5fa63afbec46532e7ec28987) - The lockfile records the currently resolved versions of the existing dependencies.
- [`5edd4da`](https://github.com/valksor/margrave/commit/5edd4dad919e7ac1d272cd4edd7df61f709c0c39) - Tests cover hosted tool forwarding, its errors and metadata, and session options that come from the environment.
- [`978c95c`](https://github.com/valksor/margrave/commit/978c95c9f2d46444ff75cca0f2164c2dad00e880) - Tests cover approval receipts, pending restore records, and the preservation and cleanup of atomic writes.
- [`070df1d`](https://github.com/valksor/margrave/commit/070df1d69ed7cc64e1117963da22dfdbd23778a1) - Tests cover socket framing limits, hosted authentication, cancellation, deadline recovery, and close ordering.
- [`f7c0890`](https://github.com/valksor/margrave/commit/f7c0890060e5a43c94b7cceb123d86dd3b1c53cd) - Tests cover that scan approvals survive an incomplete and a refetched restore.
- [`34e2226`](https://github.com/valksor/margrave/commit/34e2226fd9ae9ba420b6218873947ac92e9b2315) - Tests cover JSON preparation, scanner failures, ACLs, ownership checks, and changes between an inspection and the open.
- [`7ab41e9`](https://github.com/valksor/margrave/commit/7ab41e99d9ad2cd9177b9e9122ce59ad2f16c2aa) - Tests cover scan approval fingerprints, report retention, acceptance, and refusal when the evidence is incomplete.
- [`2fb419c`](https://github.com/valksor/margrave/commit/2fb419c0d129f9dcda515c78b0dc33bb9cd85627) - Tests cover result limits, source diversity, frontend guidance, and invalid scan approval fingerprints.
- [`a01741a`](https://github.com/valksor/margrave/commit/a01741a4e067d8506d4927d3986fa1bebe68a316) - Tests cover repository aliases, tracked revisions, concurrent publication, and git checkout verification.
- [`452e932`](https://github.com/valksor/margrave/commit/452e9320d6186919b54a945ea2efa611eb0ade0f) - The pinned Node is 26.15.0.

## 0.6.5 - 2026-12-11

### Chores

- [`08a181d`](https://github.com/valksor/margrave/commit/08a181d883848b9f3c6f697285dc5471efe8c605) - Dependencies are updated to newer versions.
- [`1311aa8`](https://github.com/valksor/margrave/commit/1311aa8f039752af1f393f5ca88339fd4df94e53) - The bundled ripwire is 0.7.1 for every supported platform.

## 0.6.4 - 2026-12-08

### Improvements

- [`df7e9ea`](https://github.com/valksor/margrave/commit/df7e9ea6940a87b3a320376b16288800f0127622) - Search weights the description of a skill above its name.

### Chores

- [`fff462b`](https://github.com/valksor/margrave/commit/fff462b9b803139934d498bdbd3bddfc25942d23) - Dependencies are updated to newer versions.

## 0.6.3 - 2026-12-06

### Improvements

- [`d00a367`](https://github.com/valksor/margrave/commit/d00a3675b283d5ef98e322a4e51ac5646497d4b7) - Search gives task-specific matches more weight and shows close alternatives from different sources. The guidance helps an agent refine or browse its search.
- [`067aaa0`](https://github.com/valksor/margrave/commit/067aaa02c8954e50c614d68581ff0237cfc7a43b) - A search that reaches the result cap gets a refinement hint, a load hint goes only to a sole exact match, and copied revisions are discounted.

## 0.6.2 - 2026-12-06

### Improvements

- [`f90c70b`](https://github.com/valksor/margrave/commit/f90c70bca81413f518fff2009800771f8683a464) - The installed skills of a git source stay on one repository pin, and their updates are published together. The skill catalog shows bundle membership.

## 0.6.1 - 2026-12-06

### Security

- [`b10bb47`](https://github.com/valksor/margrave/commit/b10bb47fc3a0e7f00c2886ceb68cf39f731ac3e7) - A lock restore can accept a scan finding only for exactly one staged commit, with its bytes, the scanner version, and every finding in the report. The approval does not carry over to another revision.
- [`3169ba5`](https://github.com/valksor/margrave/commit/3169ba5dbc161e9f56ebd5ff765e3e1368742336) - The first scan report is kept for each fingerprint, approvals survive an interrupted restore, and invalid XML character references are rejected.
- [`2268216`](https://github.com/valksor/margrave/commit/22682160a5f2cd19908c8382305ec7c26253fa89) - Permissions are checked before a prepared pack or its staging directory is used, and the docs say how to check the replacement hash before reindexing.

### Features

- [`d47e4f3`](https://github.com/valksor/margrave/commit/d47e4f3605de2ae424b2592d24e9d4a3c59ff6d8) - A prepared pack can hold JSON data with very long lines. The data is wrapped in a separate staged copy, verified, and scanned before the normal installer sees it.

## 0.6.0 - 2026-12-02

### Security

- [`842d18f`](https://github.com/valksor/margrave/commit/842d18f7ef14aec9248e31bb3c7ac4703690cf1c) - Margrave runs only its vendored ripwire and no longer falls back to a ripwire on the PATH. Without a vendored copy of the pinned version, install and update refuse and name the script that fetches it.

### Chores

- [`032f716`](https://github.com/valksor/margrave/commit/032f7160deb9599f0d36064630a46e4efbed9808) - The vendored ripwire is 0.7.0.
- [`c0c7b72`](https://github.com/valksor/margrave/commit/c0c7b72f60b111f5e2c1546ab4d0a73769f0869f) - The operand-order rewrite is listed in the file that git blame and GitHub skip.
- [`87a346c`](https://github.com/valksor/margrave/commit/87a346c561bfe6ca730c64b9c072d7704483d576) - A test pins that margrave never runs a ripwire from the PATH, and the refusals that name the fetch script say how to recover.
- [`4c8031e`](https://github.com/valksor/margrave/commit/4c8031e9345a9279d137d04f3cf718c9ab16bb4c) - The linter requires yoda conditions, and the comparisons are rewritten by the rule's own fixer. Only the operand order changed.
- [`6b1c547`](https://github.com/valksor/margrave/commit/6b1c5472e5aeb31cee19bd8779defbacd207f7bb) - Wording in the README, the contributing guide, and the security policy is tightened. Nothing changes in behaviour.

## 0.5.0 - 2026-11-30

### Security

- [`cee2d30`](https://github.com/valksor/margrave/commit/cee2d306231ea09d2251a78491de89e63713e30f) - Install, update, and lock restore refuse a source that holds a directory or a file which cannot be read, and the tree hash brackets the whole scan.

### Improvements

- [`3abc6ae`](https://github.com/valksor/margrave/commit/3abc6ae3fd6ba983010cf441c7938cc655d153c6) - margrave serve is the HTTP server by default and no longer takes the --http flag. The upgrade notes say so, and the margrave/hosted package exports handleHostedMcp only.

### Chores

- [`d23b965`](https://github.com/valksor/margrave/commit/d23b96520b38ead3e9bacb7b45358909f8877cfe) - knip and tsrs are updated, and exports that nothing in the source uses are removed.
- [`6aeeac3`](https://github.com/valksor/margrave/commit/6aeeac3038f43f4428f177b77321fd683fb8dd00) - One helper each for syncing a path, hashing bytes, naming the snapshot directory, and a missing-tolerant lstat replaces copies across the catalog, the snapshots, the safety scan, and the migration backup.

## 0.4.1 - 2026-11-27

### Chores

- [`c0f7fac`](https://github.com/valksor/margrave/commit/c0f7faca389957ee253a18a26c16e73b22fc3936) - The git test mock returns a process object of the expected type.
- [`14c36fd`](https://github.com/valksor/margrave/commit/14c36fd2423640333936ad1611439e877cf78360) - The mutation cache stamp covers every configuration file name that Stryker discovers, and a test pins the order of the stamp and report handling.
- [`7c86432`](https://github.com/valksor/margrave/commit/7c86432d8d74f83c476076cdca7cdf740a89e0ba) - The migration backup tests get ten seconds, so that they finish on a loaded machine while a hanging mutant still fails.
- [`592d84d`](https://github.com/valksor/margrave/commit/592d84d1e49d8f877bc65f27a7ae4e344f438445) - The mutation cache keeps a stamp only together with the report of the same input set, and the stamp covers the mutation configuration.
- [`4c63700`](https://github.com/valksor/margrave/commit/4c63700e0a01c5974d4131acc56bb67e4111d38d) - The mutation gate covers every source file with per-test and per-mutant timeouts, and equivalent mutants are no longer generated where a change cannot be observed.
- [`ba8d0a4`](https://github.com/valksor/margrave/commit/ba8d0a44df2c965164f2dc9253672c58b10cf84c) - Mutation testing reuses the results of a target whose source and test inputs are unchanged, instead of running every mutant again.
- [`dde72f6`](https://github.com/valksor/margrave/commit/dde72f695fd4d573bc99d9301f8f239e2a001b7a) - The migration recovery tests get ten seconds to finish their fixture setup under load.
- [`2f039ed`](https://github.com/valksor/margrave/commit/2f039edca334759ccf971d1e8cef78ab8e2f1ce7) - The lock restore test that hashes files gets time to finish before the mutation runner times out.
- [`c1c2c13`](https://github.com/valksor/margrave/commit/c1c2c1395ad925a3e6f7c619d730741669bdd419) - The skill lookup and MCP Skills mutation targets get the same timeout allowance as the lock target.
- [`ee46dcc`](https://github.com/valksor/margrave/commit/ee46dcc60bd249690fb69c722ca4909e1421f86d) - The mutation run lists the failed source files at its end, also when a run aborts.
- [`037d9ba`](https://github.com/valksor/margrave/commit/037d9bad1d76be97c0c3aa183b43aa82803a692c) - The compiler's standard library is limited to ES2024, so that Node supplies the Fetch and Web Streams types. Redundant type assertions are gone.

## 0.4.0 - 2026-11-24

### Improvements

- [`dc4230a`](https://github.com/valksor/margrave/commit/dc4230a746924c6bba46743573b2ca8c057b249b) - An oversized category, or more than 32 distinct search terms, is rejected before tokenization. The docs say how to replace copied agent instructions, and the CLI help names the public catalog opt-in.
- [`d573a14`](https://github.com/valksor/margrave/commit/d573a14d3e1089e2bb2a1a065f81ef61df2c8f3e) - A search that is scoped to a source only considers that source's rows, and a bare skill name is looked up through the existing name index.
- [`d26282d`](https://github.com/valksor/margrave/commit/d26282d19b8319c253908bdd3f4f0224f6366b28) - A skill search names a category, which narrows it with skill names and headings. The general category keeps the broad search, and the CLI and MCP input and the docs say so.

### Chores

- [`c66f429`](https://github.com/valksor/margrave/commit/c66f429dbee63ace3738ed8c5fb99d968f27b592) - Dependency updates skip the linter until the type-check backend that supports its newer version is adopted.
- [`a306cf4`](https://github.com/valksor/margrave/commit/a306cf4f54c43cae2e07ea7a7f10ca8a8f6f009e) - The linter is held at oxlint 1.94.0, because 1.95.0 turns on a rule that the pinned type-check backend does not implement.

## 0.3.5 - 2026-11-22

### Features

- [`cc1d613`](https://github.com/valksor/margrave/commit/cc1d6130ca4d92933be9a137ef56cef7fdd16c38) - The standalone server serves the skill catalog over HTTP, with the same response that the CLI prints for the skill inventory and without private installation metadata.

### Chores

- [`4d8c01d`](https://github.com/valksor/margrave/commit/4d8c01db761a1919ed55e0cd6cf3d317be60c38d) - The docs explain the CLI catalog upgrade and the proxy setup, and tests cover refused requests and raw HEAD responses.

## 0.3.4 - 2026-11-22

### Features

- [`5591ba8`](https://github.com/valksor/margrave/commit/5591ba836f0816d04006ad5a5519fa1753878060) - The JSON list of skills carries the catalog source id of every skill, so a consumer can match skills to their installed sources directly.
- [`2b9c8b4`](https://github.com/valksor/margrave/commit/2b9c8b4c45d52dc4f5ec7c186a89e374509cf0ff) - Each release publishes Margrave container images to GHCR for amd64 and arm64. They are built from the tested Linux bundles, with matching Debian sources.

### Fixes

- [`f777077`](https://github.com/valksor/margrave/commit/f777077658b416a40994cd164a7e8131fc1d5355) - A retried container publish verifies the release bundles that it reads and keeps the version tag of the previous latest image, so a rebuild cannot replace the tag that matches it.

### Chores

- [`0fa4f9b`](https://github.com/valksor/margrave/commit/0fa4f9b59c617967fa92d3cedaef8172c4277eca) - A push to master runs the tests once, as the gate of the release workflow, instead of in two workflows.

## 0.3.3 - 2026-11-22

### Security

- [`85bbe56`](https://github.com/valksor/margrave/commit/85bbe567dd62ed0b88ad0a377974f69778a5e899) - CI logs of the macOS signing job hide local account paths.

### Features

- [`aebee4a`](https://github.com/valksor/margrave/commit/aebee4a1e564a96145b2afcbb5397e84e137a0da) - The standalone binary can serve hosted MCP over HTTP itself, without Node on the machine, and it reads the skill store without migrating it.

### Chores

- [`5bdcada`](https://github.com/valksor/margrave/commit/5bdcada3384f14567d85ca59833cea15bc078d9e) - Tests cover wildcard and IPv6 listeners, and that incomplete headers and a stalled body time out while the listener keeps serving.
- [`5af7ff0`](https://github.com/valksor/margrave/commit/5af7ff096f7615b084c573e76459fae54963957c) - The release smoke test fails when the standalone HTTP server exits early, returns an error, or needs a forced stop.

## 0.3.2 - 2026-11-22

### Security

- [`1f6ab39`](https://github.com/valksor/margrave/commit/1f6ab39cf9cb4c26090c5ac4d38870c4c679b009) - The hosted handler reads its source allowlist directly.

### Features

- [`56338a4`](https://github.com/valksor/margrave/commit/56338a48e883ba78abe980db9c56740f193024c8) - A hosted MCP caller can opt in to skills.sh suggestions per call after a local miss, and the host can still opt out entirely.
- [`6902c78`](https://github.com/valksor/margrave/commit/6902c78892c5e5b55d54be8291e83d87379775b0) - Hosted MCP results carry skills.sh links with reference guidance for skills that are not installed.

### Improvements

- [`6126bc9`](https://github.com/valksor/margrave/commit/6126bc98fc188d4501059e2971d12ccac1519238) - When a search matches many competing skills, margrave asks for more detail, for example the frontend framework, instead of listing them all. Browsing on purpose stays possible from the CLI and over MCP.
- [`84ba6b7`](https://github.com/valksor/margrave/commit/84ba6b72366cde7d63ee448938350bcddc7d48e4) - Margrave asks to refine a search when it has 25 or more recommendations before the result limit, and successful CLI and MCP responses carry the same follow-up guidance.

## 0.3.1 - 2026-11-22

### Security

- [`efdcb5e`](https://github.com/valksor/margrave/commit/efdcb5e993e5933be95dcf60bc4a7897437abb52) - The ripwire installer feeds the downloaded archive to tar on standard input after its pinned SHA-256 digest passes.

### Fixes

- [`8018dd7`](https://github.com/valksor/margrave/commit/8018dd7044f2f91716923d99607a45da72b176d1) - When tar cannot be started, the ripwire installer reports the launch error, for example a missing tar executable, and still fails.

### Chores

- [`1f265ba`](https://github.com/valksor/margrave/commit/1f265ba2fe67c3a2a80a7c3849a3065a244b5486) - Every CLI child that a test starts runs in the isolated test home.
- [`f4fd93e`](https://github.com/valksor/margrave/commit/f4fd93e5db791cf45dac0ef588a9028517271276) - Unit and mutation tests get a private home directory, so they can no longer touch the real skill store of the account.
- [`ea00e13`](https://github.com/valksor/margrave/commit/ea00e13b35e0c689432a54710f5492373112d52d) - Tests assert that a skill scan closes the file handle it opened and that the inventory rejects a FIFO before opening it.
- [`51c8f50`](https://github.com/valksor/margrave/commit/51c8f504f2699193f80b7ad66003c0b272e22852) - Mutation testing runs four workers by default instead of two.
- [`dc7496a`](https://github.com/valksor/margrave/commit/dc7496a527ace9ab5a93f3e588d099294873d143) - The spawn helper copies the environment object, so the coverage settings that Node attaches no longer change the object that the regression test inspects.

## 0.3.0 - 2026-11-21

### Security

- [`05b7d7a`](https://github.com/valksor/margrave/commit/05b7d7ae7c30bc6191fae028d67d78019722dd0d) - File reads over hosted MCP are limited in size. The repository ships a loopback example and a production handler with authentication, scoped access, and admission limits.
- [`8a56797`](https://github.com/valksor/margrave/commit/8a56797b49d06d470da9efafc6bed1ceb8da4ea6) - A hosted request body that is not complete after ten seconds is cancelled and its slot is released without forwarding partial data. All three tools work on every older protocol revision that the pinned SDK supports.
- [`fc05feb`](https://github.com/valksor/margrave/commit/fc05febaff52d700aac351da6e3486c7c9839cba) - A public catalog lookup sends a separate query and never the task text, and it runs only when the caller opted in after a local miss.
- [`4fa4c0f`](https://github.com/valksor/margrave/commit/4fa4c0f70f6161cd7cbc763300d600798531b764) - Margrave records which scan accepted a skill revision and verifies indexed files on every MCP read. A git source that drifted is recovered from the exact commit that the lockfile holds.
- [`5dbd464`](https://github.com/valksor/margrave/commit/5dbd46473fb88cb03c7d321b2afa1355e258fd84) - Backup members are verified through checked handles in a separate process, staged file handles are verified before hashing, and recovery works from the verified archive bytes.

### Features

- [`3900aa0`](https://github.com/valksor/margrave/commit/3900aa0cda090d7b0f4359e24e73f2c554bfee09) - Margrave serves the MCP Skills extension, so an agent can discover skills through standard manifests and resources. CLI JSON and MCP results share the same structured provenance.
- [`e3207b3`](https://github.com/valksor/margrave/commit/e3207b37ba5d112734958074b1675aa2d36b6358) - A source can be installed with a selection of its skills. The selection survives updates and a lock restore, and catalog suggestions know what is selected.
- [`cec9d5a`](https://github.com/valksor/margrave/commit/cec9d5aa7c618144b9dedb2d9a36338657bf6a58) - The local CLI and the stdio server back up and upgrade a supported older store on first use, and they verify an interrupted upgrade before they retry it. Hosted stores keep the explicit migrate command, and the docs say how to roll back.

### Improvements

- [`feb1f1c`](https://github.com/valksor/margrave/commit/feb1f1cecda2e2f168ef7996d46554a20e78889a) - Source records and skill rows live in one SQLite catalog that is published atomically and can be recovered after an interruption, with a verified migration from the previous store format.

### Fixes

- [`8532a3f`](https://github.com/valksor/margrave/commit/8532a3f7ef1050ab6b2176de47d835cc794523f3) - Search keeps Unicode terms as they are and recommends a skill whose description uniquely matches.
- [`a73444b`](https://github.com/valksor/margrave/commit/a73444bab7bd85cbdbaba6159ea87b34381905bf) - A retried lock restore makes its snapshot durable before the catalog is published, so an interrupted sync leaves the catalog unpublished until the retry succeeds.

### Chores

- [`07b061c`](https://github.com/valksor/margrave/commit/07b061c082f800e1e3c7a992d28cf041e2752b4f) - The docs say how to recover a legacy store from a known-good backup or a clean store, how to keep the original sources, and which request deadlines and proxy timeouts apply.
- [`cb1e52d`](https://github.com/valksor/margrave/commit/cb1e52db565d70c3aeefe0dd4914d2ba8580555e) - Duplicate imports in the scan module are merged.
- [`c5122cc`](https://github.com/valksor/margrave/commit/c5122cc2a8a275f21671039f0fd58180c908a208) - Tests stop a writer around catalog publication and cleanup and check that readers keep the committed view.
- [`66b2fcd`](https://github.com/valksor/margrave/commit/66b2fcd86b66fa23d057c87c036ce2976ac0c657) - The search benchmark counts each relevant skill among the top five results, not only the first.
- [`2728d2c`](https://github.com/valksor/margrave/commit/2728d2c4dafae18de7911ee71ef73706be61244d) - Margrave requires Node 26 for the package and for a source build, and the standalone executable embeds that version.
- [`16b9a82`](https://github.com/valksor/margrave/commit/16b9a82d0ef350ce7c90e8b308a218240dcfbd9b) - The contributing guide states what a release that changes the store format must bring: a tested migration, a rollback, and an upgrade test from a populated store of the previous format.
- [`78f35eb`](https://github.com/valksor/margrave/commit/78f35eb9b7b33b2384f56791599d0899338f3364) - Mutation testing runs StrykerJS against the search ranking with the existing tests and writes a local HTML report. It is opt-in.
- [`1ee16a1`](https://github.com/valksor/margrave/commit/1ee16a14a2cf4608ef727948e5ad1f6be1ecc68d) - Tests cover catalog ownership, retry deadlines, publication, and the exact SQLite reads and rows.
- [`64d62ad`](https://github.com/valksor/margrave/commit/64d62adb7cb4685ec44d1c1a4103463f98aa5017) - Tests cover file reads at their bounds, short reads, nonblocking FIFO access, and handle cleanup.
- [`1c0c611`](https://github.com/valksor/margrave/commit/1c0c611a387e7976465c0e46ddd6a77e9ea8eed0) - Tests cover git source specifications and refs, the exact subprocess arguments, and failure causes.
- [`878cde7`](https://github.com/valksor/margrave/commit/878cde7be95259a968eb71ab5360d2938fd727c8) - Tests cover that unsupported HTTP methods return their exact error without opening a server.
- [`f198cc5`](https://github.com/valksor/margrave/commit/f198cc5ea7c35cf55294c4222973cf7eb5da3927) - Tests cover local and git selection, duplicate preflight, strict staged reads, and rejected updates.
- [`77d007c`](https://github.com/valksor/margrave/commit/77d007c9b9285e84b9ab61f8c2830d8f194354a8) - Tests cover read-only probes, journal races and ownership, and writer retries of the legacy catalog.
- [`8b416e4`](https://github.com/valksor/margrave/commit/8b416e4b28db4cd9ad769cbf64d1a7c6e148770f) - Tests cover lockfile parsing, the stable order of the inventory, and the verification of installed snapshots.
- [`03aea74`](https://github.com/valksor/margrave/commit/03aea740d65fec657aaf30a24102f3fde5e590bd) - Tests cover lock restore recovery, independent snapshots, database handle cleanup, and concurrent publication.
- [`b61c6a6`](https://github.com/valksor/margrave/commit/b61c6a6696d4cc3f3a849d611a50beafaa493d48) - Tests cover the advertised tool schema, revision validation, drift, handle closure, and the stdio allowlists of the MCP server.
- [`7a419c2`](https://github.com/valksor/margrave/commit/7a419c2d7deec17e0c99102748971422043f9982) - Tests cover pagination, resource paths, hosted scope, revision drift, and safe errors of the MCP Skills extension.
- [`a15720d`](https://github.com/valksor/margrave/commit/a15720df0ac6918f8631940489f32a3b843276d8) - Tests cover archive parsing, file identity, owner checks, reuse of an incomplete backup, and durable publication of a migration backup.
- [`9e299d1`](https://github.com/valksor/margrave/commit/9e299d1fb75aa8d7877597475bf1b3dd1bbf536a) - Tests cover archive extraction, prepared records, journal disappearance and ownership, and release of the SQLite lock during migration recovery.
- [`7b6d74a`](https://github.com/valksor/margrave/commit/7b6d74ad2952800c59782c8ff71c01b933621524) - Tests cover how the scan policy handles reported files, accepted baselines, diagnostics, and inventory hashes.
- [`2bcdeee`](https://github.com/valksor/margrave/commit/2bcdeee08b27c117e47611180a44e9965c57894a) - Tests cover scanner subprocess results, version ordering, and the report parser of the safety runner.
- [`d893dca`](https://github.com/valksor/margrave/commit/d893dcab0ec6c603964ae24bd7716e76e2261922) - Tests cover Markdown parsing, traversal order, symlink cycles, and manifest failures in the scanner.
- [`990b332`](https://github.com/valksor/margrave/commit/990b332973a04527d2345b97bd00667620ec6c0f) - Tests cover the catalog suggestions: their input, source precedence, and metadata, and the fallback when a request or its parsing fails.
- [`9c7930a`](https://github.com/valksor/margrave/commit/9c7930a54ab6d5b14da37f74c7fc69ba0ded5485) - Tests cover ranking evidence, scoped resolution, snapshot paths, revision-bound reads, and the exact output of skill lookup and loading.
- [`afde5fc`](https://github.com/valksor/margrave/commit/afde5fce7d1894b1b4d2798f8b4c7570eea36dce) - Tests cover path guards, stage ownership and writer release, alias repair, catalog publication, and source scanning.
- [`50359cd`](https://github.com/valksor/margrave/commit/50359cd4e75df59ddb99c356c15c757bb8942a16) - Tests cover source selection and listing, git tracking and local drift, and reindex publication.
- [`a575717`](https://github.com/valksor/margrave/commit/a575717d45ebe77dc4c52083d4417d08954cf580) - Tests cover concurrent catalog transitions, legacy source identity and rows, and staged publication during source migration.
- [`56f46ad`](https://github.com/valksor/margrave/commit/56f46ad05527f68bbc2a154467b8c785285c584f) - Tests cover atomic writes, filesystem errors, source records, and scan record validation.
- [`03e4270`](https://github.com/valksor/margrave/commit/03e427061bdf8e0510c48d5bdd30bad3d95050c8) - Tests cover the remaining text and agent-wrapper behaviour that mutation testing flagged.
- [`e1aaa12`](https://github.com/valksor/margrave/commit/e1aaa12e1c03d76c6a1c0358828acd90a363a526) - Every production source file is a registered mutation target, and the gate fails when any generated mutant survives.
- [`1f530da`](https://github.com/valksor/margrave/commit/1f530daf1e9fd4548156adae9b2d2c805861f252) - Tests cover real SQLite schemas, reader closure, and the evidence and races of catalog publication.
- [`de3326c`](https://github.com/valksor/margrave/commit/de3326cc8b32a7d30a12ee5f2e6875f9a6d10775) - Tests cover staged lock restores, refused scans and their retry, and snapshot drift.
- [`553dc50`](https://github.com/valksor/margrave/commit/553dc5060b9666f1ae36ff8210e1d683cc69fd96) - Tests cover backup verification, staging, and recovery on both macOS and Linux.
- [`513de14`](https://github.com/valksor/margrave/commit/513de14c5f1fd32c8adf54f4ab0d7b8475dfdaf7) - Tests cover the accepted shapes of a pending-restore marker and the handling of malformed and competing markers.
- [`211d3d6`](https://github.com/valksor/margrave/commit/211d3d649a0620e6f461527f2997c11035363cf3) - Tests cover scan-root containment, snapshot moves, and the sync order and cleanup of files and directories.
- [`9c3a370`](https://github.com/valksor/margrave/commit/9c3a3709682c23464d2db8c3fee5cb013e40cd1a) - Tests cover each simulated extraction failure in recovery, and that staged scan faults reach the strict scan.
- [`3cccf35`](https://github.com/valksor/margrave/commit/3cccf353a9b0ad6c73ed716e7675a45aea531ca6) - Directory ACL collection and PAX parsing move into a module of their own.
- [`b7ddf6d`](https://github.com/valksor/margrave/commit/b7ddf6d951da5f8307efc1f205506e6cfc9c1185) - The aislop scan findings are fixed: a transitive dependency is updated and CLI, source, and store code are separated into their own modules.
- [`346fd9e`](https://github.com/valksor/margrave/commit/346fd9ea400aef479a3239e80f7d63ae97f7a77e) - The mutation target table moves out of the runner, and a long comment on older MCP clients is shortened.
- [`05722a8`](https://github.com/valksor/margrave/commit/05722a85f3b29794f277402018d451f71344c36f) - The mutation run also exercises the backup verifier cases.
- [`7dbb704`](https://github.com/valksor/margrave/commit/7dbb704c0d209eb693de7550bd8d23c66ae32c18) - The scanner version timeout test fails only on a real timeout, not on how fast the child starts.
- [`d0eda7c`](https://github.com/valksor/margrave/commit/d0eda7cbbfee473225f9546f0088988f661ec863) - The mutation sandbox contains the release test fixtures.
- [`1dc9277`](https://github.com/valksor/margrave/commit/1dc9277b95ea0d4c1dd09fe3da637678f847b310) - Each extracted module has its own test file.
- [`4a0eb40`](https://github.com/valksor/margrave/commit/4a0eb40ecc1b9e632cae539c4f4b79f7168b8a9a) - Stdio tests pass the active mutation identifier to the children they start.
- [`5514008`](https://github.com/valksor/margrave/commit/551400875f244e10c59342c8732e0ebeec0f3a08) - Resource and logging options apply to every mutation target, and the command help explains both modes.
- [`88ae6b1`](https://github.com/valksor/margrave/commit/88ae6b14e3ec4cafcc0e6f4b175dd22d20d6a018) - The scanner and the file access module are part of the default mutation run, each with its own report.
- [`b8db616`](https://github.com/valksor/margrave/commit/b8db616838117db3b6b587da4c8fc41eb2af7f2a) - The git source module is part of the mutation gate.
- [`8be879f`](https://github.com/valksor/margrave/commit/8be879fae04f245ec9f7b38ed22edf73bc32188e) - The hosted HTTP wrapper is part of the mutation gate with its own results.
- [`58494a9`](https://github.com/valksor/margrave/commit/58494a934374099b62789ddeb1106be75df7b95c) - The lockfile format module is part of the mutation gate.
- [`a81bcd3`](https://github.com/valksor/margrave/commit/a81bcd319cd32f3fb7616f8f4f1727cc20df4ce5) - The MCP Skills adapter is part of the mutation gate with its own report.
- [`3c59743`](https://github.com/valksor/margrave/commit/3c59743e99ac7d53e74d82d25a30433ff1645b78) - The scan policy is part of the default mutation gate, with its own report.
- [`952100d`](https://github.com/valksor/margrave/commit/952100d7bbcd2bd85c933f22951cee33edf91cf3) - The safety runner is part of the default mutation gate.
- [`ce83d96`](https://github.com/valksor/margrave/commit/ce83d96eb2dbc4ad8b7915b64d9478d54adfcd50) - The catalog search is part of the default mutation gate.
- [`032f441`](https://github.com/valksor/margrave/commit/032f441d91e70a4a6ea3d734279119091c9377e1) - Skill lookup and loading are part of the mutation gate.
- [`8b8ee98`](https://github.com/valksor/margrave/commit/8b8ee98910d2e91073a7d8a8697fe3fe9d8652b5) - The store file module is part of the mutation gate.
- [`5a58176`](https://github.com/valksor/margrave/commit/5a581769de1cdbbb89ca0f3cb6750359fe5fda1e) - The mutation run of the search ranking fails when a mutant survives.
- [`6a739c5`](https://github.com/valksor/margrave/commit/6a739c53f874283dd98187eb1ea38257d95bcaf7) - pnpm test also runs local CodeQL scans of the JavaScript, the TypeScript, and the workflows, and it fails on each finding.
- [`857650b`](https://github.com/valksor/margrave/commit/857650b06a73546dece095760b4b2f4fbc0c48b2) - One mutation command runs every registered target and fails when a test leaves a mutant alive.
- [`5c310a0`](https://github.com/valksor/margrave/commit/5c310a075a83178d13aca34d8501c995f05e2e10) - The search ranking tests cover the documented ranking weights, token filtering, and the evidence boundaries of a recommendation.

## 0.2.1 - 2026-11-19

### Fixes

- [`e4f3f5a`](https://github.com/valksor/margrave/commit/e4f3f5af854095e0d9a8da83a6d46e4c7b0906ff) - Hosted MCP clients that open with an older protocol revision are served as well, one request at a time.
- [`ce4c9ac`](https://github.com/valksor/margrave/commit/ce4c9ac7eaca173102bb0fda3f3766fa5d2723db) - Local agent hosts that still open with an older MCP protocol revision can start margrave mcp again. The stdio server serves the revision that the client asked for.

## 0.2.0 - 2026-11-19

### Security

- [`87b2d41`](https://github.com/valksor/margrave/commit/87b2d41b70fd80bcdb1e67cd5bb5cdab879fba4b) - Ranked search, skill loads, and file reads over MCP are limited to the configured sources.
- [`4743bec`](https://github.com/valksor/margrave/commit/4743bec2430aecd6ca56ff668570c6857e8fe4ef) - A lock restore checks each source alias under the writer lock before it accepts an existing source, and it recreates a missing snapshot link.

### Features

- [`2b31608`](https://github.com/valksor/margrave/commit/2b31608d16b96a504b5175ab365639a1d7d33389) - A lockfile records the installed commits and skill revisions of git sources, and margrave restores a catalog from it after it verifies every source.
- [`9dd6eb2`](https://github.com/valksor/margrave/commit/9dd6eb2f53c48be23935bb2550bf45d32ea6ece7) - When an installed search finds nothing to recommend, margrave can suggest matching skills from skills.sh together with the commands that install them. The catalog fallback is opt-in.
- [`4db2151`](https://github.com/valksor/margrave/commit/4db215164784177ecf31cfbcf79e1990e0aba3ce) - Every file of a skill directory is versioned, not only the skill's main file. An update reports when a supporting file changed, and reads verify the selected revision.

### Improvements

- [`6d07b07`](https://github.com/valksor/margrave/commit/6d07b07950d1b2473644ad809beaf037d99b04cd) - A search with weak evidence recommends nothing instead of guessing, and matches on individual fields can be requested.
- [`4a2a420`](https://github.com/valksor/margrave/commit/4a2a42096f843d5e90831ce769e7cf874fe639b8) - A source check reports drift between the installed copy and the tracked commit without writing to the store, and it keeps branches and tags apart.
- [`b7eefc8`](https://github.com/valksor/margrave/commit/b7eefc884767c3ccdf5f70532486c27c8ced3630) - margrave speaks the current MCP protocol on stdio and on stateless HTTP, with the ranked tools and the scoped access on both transports.
- [`8211b65`](https://github.com/valksor/margrave/commit/8211b657b6a697b1d0e9217072141b73a181276e) - An update of a git source is published as a verified snapshot that is bound to one commit, and a failed write rolls back to the previous copy.

### Fixes

- [`740f195`](https://github.com/valksor/margrave/commit/740f195301062876120fa5df260626ef36acf4fd) - The schema version and the table counts of the index are read together, so a first install that runs at the same time cannot make a valid index look foreign.
- [`4ff59a0`](https://github.com/valksor/margrave/commit/4ff59a024bb7cb8c71cc045012f55c1b6a64895b) - margrave requires the current store format and refuses an older one unchanged, instead of migrating it.

### Chores

- [`b4c5d11`](https://github.com/valksor/margrave/commit/b4c5d1103d621579065ff79caed2137d31dbb333) - Tests again cover CLI reporting, pinned reads, races between git sources, and the publication and recovery of lockfiles.
- [`17e9efb`](https://github.com/valksor/margrave/commit/17e9efb6e99052dce2c91562c1d1511b9166ab0f) - The release smoke test reads the packaged version through MCP discovery and includes the reply when the check fails.
- [`46775b6`](https://github.com/valksor/margrave/commit/46775b661c177b00b9289d24520032f976d56b26) - A source check reports no change when it skips an invalid skill beside a valid one.

## 0.1.5 - 2026-11-19

### Improvements

- [`e1be029`](https://github.com/valksor/margrave/commit/e1be029d89ff7c4c18d7900a7981b9cf51a571b9) - The standalone executable is smaller, because nonessential native symbols are stripped before signing.

### Chores

- [`13a2608`](https://github.com/valksor/margrave/commit/13a260816f8aa797dd81cd3d5e412ec42700b90a) - A standalone build from a checkout gets its own command name and a dirty version suffix, so it runs beside a release installation.
- [`5885391`](https://github.com/valksor/margrave/commit/588539140198894f76d377e006053ef5492fc0e6) - The unused-code check knows that the standalone build uses the strip command of the system.
- [`f69dec0`](https://github.com/valksor/margrave/commit/f69dec094f0b559d9c915297d91f1c56aaef624f) - The source install instructions verify the install by the path of the installed executable, before its directory is on the PATH.

## 0.1.4 - 2026-11-19

### Features

- [`0e1e45e`](https://github.com/valksor/margrave/commit/0e1e45e00e7b44832024959fa77c7b752cc35f4a) - margrave version, --version, and -v print the version. It resolves the same way from a source build, the npm package, and the release bundle.

## 0.1.3 - 2026-11-18

### Security

- [`57c90d9`](https://github.com/valksor/margrave/commit/57c90d97f58c2e0377d450a0bff250fc493ad4d4) - The macOS signing job accepts only a bundle whose ripwire is a regular file, and its errors name an expired, revoked, or untrusted certificate as causes.
- [`3ef2696`](https://github.com/valksor/margrave/commit/3ef2696beaefb975ddae41e3b9d88d15dbc7b4fa) - The ripwire in the macOS bundle is signed with a Developer ID and notarized by Apple.
- [`5fa5cc0`](https://github.com/valksor/margrave/commit/5fa5cc0439f0f94c5de5fbe483ea052954749a16) - The notarize workflow requires the exact path of the build workflow.
- [`fca1155`](https://github.com/valksor/margrave/commit/fca1155a28234f14f12fe0076c90be94d99b0306) - The macOS signing job runs on a dedicated self-hosted runner with a system-only PATH, and it holds the key material for less time.
- [`c8d211f`](https://github.com/valksor/margrave/commit/c8d211fbcee7fc8dd5b255e721a57135821d058e) - The signing job calls notarytool by its root-owned path, and the docs say that the smoke test runs the signed binaries on the signing machine as its user.
- [`3d90c52`](https://github.com/valksor/margrave/commit/3d90c529b06d9e49cf721138b61ff49733f2956c) - The notarize workflow runs only for the build workflow, and the release notes say that a release Apple rejects stays a pre-release.

### Features

- [`9f7e87c`](https://github.com/valksor/margrave/commit/9f7e87c1f3e2f2fc87362347454dd9c9f3758195) - pnpm run build:sea builds margrave as one standalone executable with Node embedded. The pinned Node is 26.13.0, the runtime in the binary, and the npm package keeps working on Node 24 and later.
- [`4550e84`](https://github.com/valksor/margrave/commit/4550e842ed93ff8913977870eba5e77b207e31fd) - Each release bundle carries margrave as one standalone binary together with ripwire and the license files. It needs neither Node nor a node_modules directory.

### Improvements

- [`48bcf86`](https://github.com/valksor/margrave/commit/48bcf86a0277ffc4e1850503c8fa7ae8d538327a) - A release is published right after signing, as a pre-release that is not yet the latest. A separate workflow waits for Apple's notarization and then makes it a normal release.

### Fixes

- [`cd86316`](https://github.com/valksor/margrave/commit/cd86316cb52751d6a36dad810cf00d2bc4d98ce9) - When margrave runs as the standalone binary, margrave wrap names the binary in the agent configuration instead of a Node path that a Homebrew upgrade deletes.
- [`e21376e`](https://github.com/valksor/margrave/commit/e21376e9c9fc7d3f9788b46a5eead1bc9e0bdcb0) - Text inside a code example of a skill keeps its body match in search without gaining heading weight.

### Chores

- [`209e873`](https://github.com/valksor/margrave/commit/209e8733fb0a7338a4ad49ce44aaff26d202a8d7) - The macOS binary carries only the two entitlements that its JavaScript engine needs under the hardened runtime.
- [`85f2907`](https://github.com/valksor/margrave/commit/85f290750e6a3b7b06bdd992fc93135a8c448c58) - The README example for margrave wrap shows the real location of the release binary.
- [`634a705`](https://github.com/valksor/margrave/commit/634a70544c72f860d4f7e70f5237681ff3acafea) - The README says that the release bundles and the Homebrew install need no Node, that the npm package needs Node 24 or newer, and how to upgrade from an earlier 0.1 install.
- [`a307ed8`](https://github.com/valksor/margrave/commit/a307ed8081b3c3d22f6440254cc383856780d1c7) - The upgrade note names the real boundary, covers Homebrew installs, and gives its steps in a working order. The bundle smoke test checks more of the release.
- [`1ee7b09`](https://github.com/valksor/margrave/commit/1ee7b0919687f134803c8801a5abb6acf9ac9638) - The macOS quarantine note asks for the bundled ripwire only, not for the whole bundle.
- [`3971a8c`](https://github.com/valksor/margrave/commit/3971a8c70ace1d5811560477d760cfdf40ae60d9) - The pinned Node is 26.13.1, the latest Node 26 LTS patch. The release binary embeds it.
- [`f44b236`](https://github.com/valksor/margrave/commit/f44b23641bf511008e0cef802565a6c3564e5d21) - The index tests read a file's bytes and its inode through one handle.
- [`aff3346`](https://github.com/valksor/margrave/commit/aff3346e75fc3e204b07098fab982b69d923afc4) - CI runs the test suite on Node 24 as well, the oldest version that the npm package supports.
- [`e68de18`](https://github.com/valksor/margrave/commit/e68de18618c754328fe2881e7d3aeabd239c5751) - The workflow linter knows the signing runner's label.
- [`71b5a59`](https://github.com/valksor/margrave/commit/71b5a596355743b6bda0d86ca7c133b855c0d70d) - The contributing guide says that the signing job signs and that Apple notarizes.

## 0.1.2 - 2026-11-18

### Security

- [`6c03340`](https://github.com/valksor/margrave/commit/6c033400f21f800c4c9f60c7590aea27de9e7d15) - Files are checked and read through one file handle that never follows a symlink.
- [`d865c66`](https://github.com/valksor/margrave/commit/d865c6667290cd5fcf5838663d8a8ab1b38665c6) - An index file written by another program is refused and left unchanged, and SQLite errors are named, corrupt files included.
- [`9196479`](https://github.com/valksor/margrave/commit/9196479eaee5ba13f0f470e68e815edc2cf81e2c) - The CLI removes terminal control sequences from everything it writes to stderr, including raw errors and git output.

### Improvements

- [`177de01`](https://github.com/valksor/margrave/commit/177de01ead6bf40aad9d575640aa8080358bdf0b) - The skill index is a SQLite database instead of a JSON file that every call parsed in full, so a search stays fast as the store grows: about 8 ms instead of 1.8 s on a store of 8,180 skills.

### Fixes

- [`3912549`](https://github.com/valksor/margrave/commit/3912549a9df3b458ec5087767690a4bdac3fcbf5) - Two first-time installs into an empty store no longer lose skills. The index is initialized in place under the write lock.
- [`80c9e4b`](https://github.com/valksor/margrave/commit/80c9e4ba4e7ac578fca12612e8ed3f73b75d7dde) - margrave never deletes the index on its own. A file that is not a margrave index stops every command with a message that says to move it aside and reindex.

### Chores

- [`a6650bd`](https://github.com/valksor/margrave/commit/a6650bdf6f4a51443324405a522e3298798fdadd) - The FIFO tests release their blocked reader afterwards, so a failing run still exits.

## 0.1.1 - 2026-11-18

### Security

- [`a55be1e`](https://github.com/valksor/margrave/commit/a55be1ed7df02036f19aee7405e05f56cbf468f1) - The pre-commit hook ends the tools' options before the staged file list.
- [`22ef3ac`](https://github.com/valksor/margrave/commit/22ef3ac3b577bf1d03002e6b20828c825baaf3cf) - Scan warnings escape control characters that come from a skill publisher's paths and names.
- [`b27c0a0`](https://github.com/valksor/margrave/commit/b27c0a0a946d590d910030d2d7b2236535b67024) - Hosted MCP no longer serves the git metadata of a git source.
- [`864cba9`](https://github.com/valksor/margrave/commit/864cba9648e6d693c6ee934ed5b99e369cbf4ee6) - Two dependencies of the coverage tool are updated to their fixed major versions.
- [`d3cfec1`](https://github.com/valksor/margrave/commit/d3cfec1dd69ed3607b61547829c42fb55003cfbb) - The scan runs the vendored, SHA-pinned ripwire whenever it exists.
- [`3e85d70`](https://github.com/valksor/margrave/commit/3e85d7097df04b1a3d48ea969ecce75c7584420e) - The ripwire version checks are stricter: a pre-release counts as older, and the vendored binary runs only with its version stamp.

### Features

- [`422bb37`](https://github.com/valksor/margrave/commit/422bb3767daa726c175659a23a101b9fe73f2246) - A host application can serve the same three tools over HTTP with the margrave/hosted handler, a stateless handler that takes a request and returns a response.
- [`617a9cb`](https://github.com/valksor/margrave/commit/617a9cb299d18a08d05a51e01f264cadfb7bd908) - margrave keeps agent skills in one store that no agent loads by default. An agent asks for what it needs with margrave find, reads one skill with margrave load, or uses the same operations through the stdio MCP server. Sources are GitHub repositories in the skills.sh layout, git URLs, or local directories.

### Improvements

- [`720679f`](https://github.com/valksor/margrave/commit/720679f5eba17780dec3905ea25fcead3373bf52) - An update of a source that needed the unsafe override at install is refused only for findings that the installed copy does not already have. Scans are summarized, and search uses the Porter stemmer.

### Fixes

- [`b9dd933`](https://github.com/valksor/margrave/commit/b9dd9338125ce1bcb592af1871b30586b553328d) - Search matches a base word with its inflected forms: analyze finds analyzing, policy finds policies, and image finds imaging.
- [`fb8c053`](https://github.com/valksor/margrave/commit/fb8c053e83b670ad327a908bb6124264462ff78e) - A git source installed without a ref now records the branch that the default resolved to at install time, so an update stays on that branch instead of following a default branch that switched.
- [`aa50512`](https://github.com/valksor/margrave/commit/aa50512460ea6a2cea75c189656a75df160fdb77) - npm commands work again inside the repository. The guard that made npm refuse every command is gone, and the package manager field still pins pnpm.

### Chores

- [`2354234`](https://github.com/valksor/margrave/commit/2354234b251df0a55a624fd2679ce7d6b7c0f504) - Every push and pull request runs the checks in CI, CodeQL scans the code and the workflows, and every push to master publishes a release with one bundle per platform. Dependabot keeps the dependencies current.
- [`8c344c2`](https://github.com/valksor/margrave/commit/8c344c223a2fa9d937c291ad04dc2629ce34f907) - margrave is licensed under BSD-3-Clause, and the repository gains a security policy, a contributing guide, a code of conduct, and templates for issues and pull requests.
- [`883beac`](https://github.com/valksor/margrave/commit/883beacaea2c1a52e776456b3d1f4c3803665c7e) - The repository gains scripts for linting, formatting, type checking, and finding unused code.
- [`c0c1c32`](https://github.com/valksor/margrave/commit/c0c1c32f0e9683a960614026de892896b251b913) - The build runs tsrs, the Rust port of the TypeScript compiler, and is about four times faster. The output is unchanged.
- [`b1ba94f`](https://github.com/valksor/margrave/commit/b1ba94fb2648108963b1316228dcc6cacf7ec422) - The README says how an update treats a git source that was installed without a pinned ref, and names the ref option for pinning.
- [`b2e52fc`](https://github.com/valksor/margrave/commit/b2e52fce2bba7d404e2787db01103732dfed9b55) - The test run fails when coverage of the source drops below 100 percent.
- [`6c797ce`](https://github.com/valksor/margrave/commit/6c797cec89000b2f1dab66d7779b37433234240f) - The build downloads the pinned ripwire release, checks its SHA-256, and vendors only the binary and its license. The scan uses the vendored copy when ripwire is not on the PATH.
- [`acc8e16`](https://github.com/valksor/margrave/commit/acc8e16843f206153663631c682d04fbfa9ddab9) - The code base is formatted with prettier. Nothing changes in behaviour.
- [`ef59cfd`](https://github.com/valksor/margrave/commit/ef59cfd4f980626926f56ae3af5b795fd8594a2b) - The formatting commit is listed in the file that git blame and GitHub skip.
- [`92319df`](https://github.com/valksor/margrave/commit/92319dffc39aca0924a8784d7d0b7f4a189574d3) - The README note on hosted skill ids also covers GitHub subpaths.
- [`7e713f7`](https://github.com/valksor/margrave/commit/7e713f76a7d597f2fbee8f0c4ea13528cf77bd46) - The README says which parts of a source name a hosted MCP client sees in a skill id.
- [`607127b`](https://github.com/valksor/margrave/commit/607127b46fad9e110d73e6b54855364394575e8d) - margrave requires Node 27 and pins its alpha build. The README says how to install that build.
- [`28897bf`](https://github.com/valksor/margrave/commit/28897bfe7b4835dc82c98188100da143c400c4d6) - The README note on hosted skill ids covers every form of git source, not only local file URLs.
- [`38c7b01`](https://github.com/valksor/margrave/commit/38c7b012741958302f0ed83a63065575f4924cfe) - The bundle install steps say to create the bin directory and to put it on the PATH.
- [`c123a8b`](https://github.com/valksor/margrave/commit/c123a8b8ee170c8b802dc12055b75aa61006c305) - The repository uses pnpm with a pnpm lockfile instead of npm.
- [`2f068e1`](https://github.com/valksor/margrave/commit/2f068e146557efd5bc8066c86c6369a56dd99025) - pnpm lint:fix applies the linter's automatic fixes.
- [`157e0b3`](https://github.com/valksor/margrave/commit/157e0b36fcedc4fa6947ba8ab462add519f983d0) - A pre-commit hook runs the linter's fixes and prettier on the staged files.
- [`7b71dfd`](https://github.com/valksor/margrave/commit/7b71dfd5fbaa9762a7e39df6aee5e37904ecefe9) - The contributing guide describes pnpm lint:fix, the pre-commit hook, and the coverage report.
- [`e1c481d`](https://github.com/valksor/margrave/commit/e1c481d9e3c5664b7e50f84ba908e8a3daf40b70) - The bundle staging no longer deletes a script that the production install never runs anyway.
- [`985253c`](https://github.com/valksor/margrave/commit/985253ca43e2606419b9a820e68de1aa92f0944e) - Four stricter TypeScript checks are on: implicit overrides, implicit returns, switch fallthrough, and unused locals.
- [`c46b043`](https://github.com/valksor/margrave/commit/c46b043abe36158fa2ffa97e568b2490ce2df257) - Seven type-aware lint rules are turned on as errors. None of them has a finding today.
- [`cac4139`](https://github.com/valksor/margrave/commit/cac4139364364111e68e4e184d63bf33f94af568) - Log files, environment files, caches, and the local state of other tools are kept out of commits.
- [`e0e0688`](https://github.com/valksor/margrave/commit/e0e0688f97e641e75c968b4479015de53921d04d) - The formatter skips the coverage directory.
- [`04d91d3`](https://github.com/valksor/margrave/commit/04d91d3b424c07f177fd69314f87d5211045e60d) - npm stops with an error inside the repository instead of installing it, so that only pnpm is used here.
- [`ade6144`](https://github.com/valksor/margrave/commit/ade61445a5686d4fc63976be420607626bb1bb60) - The linter runs type-aware rules and type checks over the source and the tests.
- [`ac65977`](https://github.com/valksor/margrave/commit/ac65977a76725d678fa92ca889c8be8121783329) - Tests cover that git metadata is not served for a git source, and that an update removes it from an older install.
- [`94e17f1`](https://github.com/valksor/margrave/commit/94e17f1b5d89fe53218395636b932971bb9022ef) - CI uploads the test coverage to Coveralls, and the README shows the badge.
