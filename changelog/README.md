# Changelog fragments

Each feature adds one file here in the push that lands it, including a fix, a security fix, and a tooling change. One file per change means two changes never edit the same file, so the changelog never conflicts.

## Write

Name: `changelog/YYYY-MM-DD-<slug>.md`. The date is the day the fragment is written. The slug names the change in a few lowercase words.

```markdown
---
type: feature
---

Skill search asks for the frontend framework when installed skills cover competing families.
```

`type` is one of:

| Type          | Use for                                   |
| ------------- | ----------------------------------------- |
| `feature`     | Something new a user can do               |
| `improvement` | Something existing works better or faster |
| `fix`         | A bug fixed                               |
| `security`    | A vulnerability or permission fix         |
| `chore`       | Tooling, CI, dependencies, and refactors  |

The body is one to three plain sentences that say what changed for the person using it, not how. No headings, no lists, no file names. Write one paragraph without a mention, an issue reference, a link, or HTML. The release notes publish the text as written, and GitHub would notify, link, or render each of them, so the check rejects them. If the change grows before you push again, update its fragment. A later change gets a fragment of its own.

A `security` fragment says what is fixed. It never says what was exposed, what an attacker could do with it, or how the attack worked. When the fix cannot be described that way, name only the area: "Security fix in the hosted MCP file reads." No check can tell one wording from the other, so the review reads every `security` fragment for it.

## Check

`node scripts/check-changelog.mjs` runs at the end of `pnpm lint`, which CI runs on every push and pull request. It fails on a fragment with a wrong name or format, on a secret or a link in a fragment or in `CHANGELOG.md` (outside the generated commit-link prefix), and on a push to `master` or a pull request that changes the repository and adds no fragment. In CI on `master` it checks the commits of the push. On a pull request, on a `feature/*` branch, and locally it checks the commits that are not on `origin/master` yet.

If a push to `master` fails the check, add the fragment in a new commit and push again. The next release ships with its notes.

The pre-push hook runs the check on the commits being pushed, each read as it holds its files. Below the tip of a push, the changelog rules refuse one thing only: a secret in a changelog file, even when a later commit removed it, because the secret would stay in the pushed history. A wrong name, a wrong shape, or a link that a later commit repaired does not stop the push. A document that directs agents is still refused there, as the next section says.

What the check enforces:

- At least one fragment per push or pull request. Whether each change has its own fragment is checked in review.
- A new fragment. Editing an old one is not enough, because the release notes list only the fragments a release adds.
- A push that removes a fragment must add one. A rename does that, which is how a wrong file name is repaired.
- Text that is safe to publish, in a fragment and in `CHANGELOG.md`: no mention, issue reference, link, or HTML. The only link a `CHANGELOG.md` entry may carry is the commit-link prefix the release workflow puts at its start.
- No secret in a fragment and in `CHANGELOG.md`: a token or key, a web token, a private key, a password in a URL, an assigned secret, or a home-directory path. The finding names the file, the line and the kind, never the value.
- A line of prose that reads like an assignment, as in `the token: <a value of twelve characters without a space>`, is refused the same way. Write the sentence in other words, for example `an API key passed with --api-key`.

What a push may do without a new fragment:

- Repair fragments only: edit one, or edit this README.
- Carry only commits by Dependabot. A commit a person adds to a Dependabot branch, such as a lockfile fix, is not exempt and needs a `chore` fragment.

What the check leaves to review:

- Changes that exist only in a merge commit.
- A released fragment that is renamed is listed again, because the rename counts as a new fragment.
- On a pull request the check and the scan run the pull request's own copy of the workflow and of the scripts, so its author can change or remove them. The merge review is the gate there.
- A local run is only as good as its `origin/master`. When that is stale, the range is wider and an earlier fragment can satisfy it. CI is authoritative.
- Anyone who can push to `master` can change the check, and the Dependabot identity can be copied with `git commit --author`. The check is a convenience, not a trust boundary.
- The wording of a `security` fragment. The check cannot tell what is fixed from what was exposed.
- A secret of a kind the rule does not list, and a private detail that is not a home path. The list is short on purpose, so read the entry once more before you push.

## Scan

`pnpm scan:docs` runs the vendored ripwire over the files agents read that git tracks: Markdown, `.mdx`, `.mdc`, `.mcp.json`, and `.cursorrules`, this folder and `CHANGELOG.md` included. It fails on injected instructions, exfiltration commands, and frontmatter overrides, and on a file that is not UTF-8 text, which ripwire would read as clean. The pre-push hook runs it on every commit being pushed, and CI runs it on every push and pull request. It does not detect a secret or a write-up of a vulnerability: the rules above cover those in the changelog.

What the scan cannot do:

- It stops nothing on its own. `git push --no-verify`, `LEFTHOOK=0`, and an install with `--ignore-scripts` skip the hook, and on `master` CI runs only after the push. The scan guards against accidents; it is not a trust boundary.
- It does not read pull request titles and descriptions, which GitHub lists under the release notes of a release.

## Read

The file names sort by date, so `ls changelog/2*` lists the changes oldest first and `ls -r changelog/2* | head -20` gives the newest twenty. Read the fragments whose slugs relate to the work at hand before starting a change.

Fragments dated before 16 December 2026 were written afterwards from the commit history of `master`, one for each change.

## Release notes

The release workflow starts the release notes with the fragments a release adds, grouped by type, before the install notes. A fragment is one bullet there, ordered by its file name inside its type. Each bullet starts with the commit link of the commit that added its fragment. When that commit is not the maintainer's, the bullet names the author after the link: a GitHub noreply email gives a linked login, a safe display name is plain text, and an unsafe name leaves the commit link without a thanks. The maintainer's own commits get the commit link alone. The check validates the shape of this prefix, not who authored a commit. The same section becomes the release's part of `CHANGELOG.md` in the repository, above the releases before it. The workflow writes that file when it bumps the version, so do not edit it by hand.
