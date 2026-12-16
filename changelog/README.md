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

The body is one to three plain sentences that say what changed for the person using it, not how. No headings, no lists, no file names. Write one paragraph without a mention or an issue reference: the release notes publish the text as written, and a mention or an issue reference would notify or link when the release is published. If the change grows before you push again, update its fragment. A later change gets a fragment of its own.

## Check

`node scripts/check-changelog.mjs` runs at the end of `pnpm lint`, which CI runs on every push and pull request. It fails on a fragment with a wrong name or format, and on a push to `master` or a pull request that changes the repository and adds no fragment. In CI on `master` it checks the commits of the push. On a pull request, on a `feature/*` branch, and locally it checks the commits that are not on `origin/master` yet.

If a push to `master` fails the check, add the fragment in a new commit and push again. The next release ships with its notes.

What the check sees:

- At least one fragment per push or pull request. Whether each change has its own fragment is checked in review.
- A new fragment. Editing an old one is not enough, because the release notes list only the fragments a release adds.
- A push that only repairs fragments: it edits one, renames one with a wrong name, or edits this README.
- A push that only removes fragments fails.

What the check does not see:

- Commits by Dependabot need no fragment. A commit a person adds to a Dependabot branch, such as a lockfile fix, needs a `chore` fragment.
- A rename counts as a new fragment, so a released fragment that is renamed is listed again.
- Changes that exist only in a merge commit.
- On a pull request the check runs the pull request's own copy of the workflow and of the script, so its author can change or remove it. The merge review is the gate there.
- A local run is only as good as its `origin/master`. When that is stale, the range is wider and an earlier fragment can satisfy it. CI is authoritative.
- Anyone who can push to `master` can change the check, and the Dependabot identity can be copied with `git commit --author`. The check is a convenience, not a trust boundary.

## Read

The file names sort by date, so `ls changelog/2*` lists the changes oldest first and `ls -r changelog/2* | head -20` gives the newest twenty. Read the fragments whose slugs relate to the work at hand before starting a change.

Fragments dated before 16 December 2026 were written afterwards from the commit history of `master`, one for each change.

## Release notes

The release workflow starts the release notes with the fragments a release adds, grouped by type, before the install notes. A fragment is one bullet there, ordered by its file name inside its type.
