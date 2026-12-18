import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { git, tmp } from "./helpers.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/check-changelog.mjs", import.meta.url));
const DEPENDABOT = "dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>";
const FRAGMENT = "---\ntype: fix\n---\n\nThe archive retries a failed upload.\n";
const FRAGMENT_FILE = "changelog/2026-12-16-archive.md";
const CODE = (line: number) => `export const a = ${line};\n`;

type Files = Record<string, string | null>;

/**
 * The check, run in `repo` the way CI has it: `since` is the workflow's CHANGELOG_SINCE, `at` the hook's CHANGELOG_AT,
 * or the variable is absent.
 */
function check(repo: string, since?: string, at?: string): { status: number | null; output: string } {
  // The script ignores the global and system git configuration, as the `git` wrapper of the tests does, and reads no GITHUB_* variable.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env)) if (key.startsWith("GITHUB_")) delete env[key];
  delete env.CHANGELOG_SINCE;
  delete env.CHANGELOG_AT;
  if (undefined !== since) env.CHANGELOG_SINCE = since;
  if (undefined !== at) env.CHANGELOG_AT = at;
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: repo, env, encoding: "utf8" });
  return { status: result.status, output: result.stderr };
}

/** A repository on `master` whose `origin/master` is its first commit. `commit` returns the new HEAD. */
async function repository(t: TestContext) {
  const dir = await tmp("margrave-changelog-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await git(dir, "init", "-q", "-b", "master");
  const put = (files: Files) => {
    for (const [file, content] of Object.entries(files)) {
      const at = join(dir, file);
      if (null === content) rmSync(at);
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, content);
      }
    }
  };
  const head = async () => (await git(dir, "rev-parse", "HEAD")).trim();
  const commit = async (subject: string, files: Files = {}, author?: string) => {
    put(files);
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", ...(author ? ["--author", author] : []), "-m", subject);
    return head();
  };
  /** What the remote holds for `master`: `HEAD` of the current checkout unless another commit is named. */
  const origin = (at = "HEAD") => git(dir, "update-ref", "refs/remotes/origin/master", at);
  const first = await commit("start", { "changelog/README.md": "# Changelog fragments\n", "src/a.ts": CODE(1) });
  await origin();
  return { dir, first, head, commit, origin };
}

test("the format check names a fragment with a wrong name, type, or text and ignores what git does not track", async (t) => {
  const r = await repository(t);
  await r.commit("add fragments", {
    [FRAGMENT_FILE]: FRAGMENT,
    "changelog/bad.md": FRAGMENT,
    "changelog/2026-12-16-hotfix.md": FRAGMENT.replace("fix", "hotfix"),
    "changelog/2026-12-16-empty.md": "---\ntype: fix\n---\n\n",
  });
  // Files that git does not track are not fragments, and README.md is not one either.
  writeFileSync(join(r.dir, "changelog", ".DS_Store"), "stray\n");
  writeFileSync(join(r.dir, "changelog", "notes.txt"), "stray\n");
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  for (const naming of ["changelog/bad.md: name it", "hotfix.md: write", "empty.md: write"]) {
    assert.ok(found.output.includes(naming), found.output);
  }
  assert.doesNotMatch(found.output, /archive\.md|README/u);
});

test("text with a mention, an issue reference, a link in any form, or HTML is named, because the release notes publish it as written", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  await r.commit("add fragments", {
    "changelog/2026-12-16-mention.md": text("@owner approved this."),
    "changelog/2026-12-16-issue.md": text("Fixes #12."),
    "changelog/2026-12-16-cross.md": text("Fixes GH-12."),
    "changelog/2026-12-16-lower.md": text("Fixes gh-12."),
    // The other direction: words that merely end like a reference stay plain.
    "changelog/2026-12-16-plain.md": text("The through-12 path and the agh-1 name stay plain."),
    "changelog/2026-12-16-link.md": text("See [the guide](https://example.org)."),
    "changelog/2026-12-16-reference.md": text("See [the guide][1].\n\n[1]: https://example.org"),
    "changelog/2026-12-16-address.md": text("Read https://example.org/guide."),
    "changelog/2026-12-16-html.md": text("Now <b>faster</b>."),
    "changelog/2026-12-16-bracket.md": text("Broken <> markup."),
    "changelog/2026-12-16-spaced.md": text("Tag < b> shapes."),
  });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  for (const name of [
    "mention.md",
    "issue.md",
    "cross.md",
    "lower.md",
    "link.md",
    "reference.md",
    "address.md",
    "html.md",
    "bracket.md",
    "spaced.md",
  ]) {
    assert.ok(found.output.includes(`changelog/2026-12-16-${name}:5: the changelog publishes the text as written`), found.output);
  }
  assert.equal(found.output.includes("plain.md"), false, found.output);
  // The message names what matched, so the author of a longer fragment need not search for it.
  assert.ok(found.output.includes('found "@owner"'), found.output);
  assert.equal(found.output.includes("write the type block"), false, found.output);
});

test("a secret, a password in a URL, a private key, an assigned secret, and a home path are refused by kind, and the message never shows the value", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  // Each value is put together here, so that no secret shape is written into this file.
  const cases: [string, string, string][] = [
    ["token.md", ["gh", "p_0123456789abcdef0123456789abcdef"].join(""), "a token or key"],
    ["key.md", ["AK", "IA0123456789ABCDEF"].join(""), "a token or key"],
    [
      "web.md",
      ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJsb2dvIjoxMjM0NTY3ODkwIn0", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"].join("."),
      "a web token",
    ],
    ["block.md", ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join(""), "a private key"],
    ["url.md", ["https://jane:", "s3cretpass@example.org/repo.git"].join(""), "a password in a URL"],
    ["assigned.md", ["Set SECRET=", "0123456789abcdef0123456789 before the run."].join(""), "an assigned secret"],
    ["home.md", ["/Users/", "jane.doe/"].join(""), "a home-directory path"],
  ];
  await r.commit("add fragments", {
    ...Object.fromEntries(cases.map(([name, value]) => [`changelog/2026-12-16-${name}`, text(value)])),
    // The other direction: a word that contains the shape of a key is a word.
    "changelog/2026-12-16-shape.md": text("The task-management-and-everything-else option stays a word."),
  });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  for (const [name, value, kind] of cases) {
    assert.ok(found.output.includes(`changelog/2026-12-16-${name}:5: ${kind} is not published in the changelog`), found.output);
    assert.equal(found.output.includes(value), false, found.output);
  }
  assert.equal(found.output.includes("shape.md"), false, found.output);
});

test("CHANGELOG.md is checked like a fragment: a link or a secret in it fails, and a clean file passes", async (t) => {
  const r = await repository(t);
  const clean = "# Changelog\n\nEvery release.\n\n## 0.1.0 - 2026-12-16\n\n### Fixes\n\n- A fix.\n";
  let previous = await r.commit("add the changelog file", { "CHANGELOG.md": clean });
  assert.equal(check(r.dir, previous).status, 0);
  previous = await r.commit("add a link", { "CHANGELOG.md": `${clean}See [the guide](https://example.org).\n` });
  const linked = check(r.dir, previous);
  assert.equal(linked.status, 1);
  // The clean file has nine lines, so the added line is the tenth.
  assert.ok(
    linked.output.includes(
      'CHANGELOG.md:10: the changelog publishes the text as written, so outside the generated commit-link prefix it has no mention, issue reference, link, or HTML; found "]("',
    ),
    linked.output,
  );
  const token = ["gh", "p_0123456789abcdef0123456789abcdef"].join("");
  await r.commit("add a token", { "CHANGELOG.md": `${clean}The token ${token} was rotated.\n` });
  const leaked = check(r.dir, previous);
  assert.equal(leaked.status, 1);
  assert.ok(leaked.output.includes("CHANGELOG.md:10: a token or key is not published in the changelog"), leaked.output);
  assert.equal(leaked.output.includes(token), false, leaked.output);
});

test("CHANGELOG.md accepts the generated commit-link prefix in every valid form", async (t) => {
  const r = await repository(t);
  const link = (sha: string) => `[\`${sha.slice(0, 7)}\`](https://github.com/valksor/margrave/commit/${sha})`;
  const sha = (char: string) => char.repeat(40);
  const clean =
    "# Changelog\n\n## 0.1.0 - 2026-12-16\n\n### Fixes\n\n" +
    `- ${link(sha("a"))} - Own fix.\n` +
    `- ${link(sha("b"))} Thanks [@alice](https://github.com/alice)! - Linked fix.\n` +
    `- ${link(sha("c"))} Thanks Jane Doe! - Plain fix.\n` +
    `- ${link("d".repeat(64))} - Long fix.\n`;
  const previous = await r.commit("write a credited changelog", { "CHANGELOG.md": clean });
  assert.equal(check(r.dir, previous).status, 0);
});

test("CHANGELOG.md rejects a malformed, forged, or unsafe credit prefix", async (t) => {
  const r = await repository(t);
  const base = (line: string) => `# Changelog\n\n## 0.1.0 - 2026-12-16\n\n### Fixes\n\n${line}\n`;
  const sha = "a".repeat(40);
  const short = "aaaaaaa";
  const commit = `https://github.com/valksor/margrave/commit/${sha}`;
  const previous = await r.commit("write the changelog", { "CHANGELOG.md": base("- A fix.") });
  const cases: [string, string][] = [
    ["wrong repository", `- [\`${short}\`](https://github.com/other/margrave/commit/${sha}) - Fix.`],
    ["wrong host", `- [\`${short}\`](https://evil.example/valksor/margrave/commit/${sha}) - Fix.`],
    ["uppercase hex", `- [\`${short}\`](https://github.com/valksor/margrave/commit/${"A".repeat(40)}) - Fix.`],
    ["39-char SHA", `- [\`${short}\`](https://github.com/valksor/margrave/commit/${"a".repeat(39)}) - Fix.`],
    ["65-char SHA", `- [\`${short}\`](https://github.com/valksor/margrave/commit/${"a".repeat(65)}) - Fix.`],
    ["mismatched short SHA", `- [\`bbbbbbb\`](${commit}) - Fix.`],
    ["mismatched login URL", `- [\`${short}\`](${commit}) Thanks [@alice](https://github.com/bob)! - Fix.`],
    ["mention in plain name", `- [\`${short}\`](${commit}) Thanks Alice @evil! - Fix.`],
    ["link in plain name", `- [\`${short}\`](${commit}) Thanks [x](https://evil.example)! - Fix.`],
    ["HTML in plain name", `- [\`${short}\`](${commit}) Thanks <b>Alice</b>! - Fix.`],
    ["issue reference in plain name", `- [\`${short}\`](${commit}) Thanks GH-12! - Fix.`],
    ["link after the prefix", `- [\`${short}\`](${commit}) - See [the guide](https://example.org).`],
    ["mention after the prefix", `- [\`${short}\`](${commit}) - Thanks @evil.`],
    [
      "token-shaped login",
      `- [\`${short}\`](${commit}) Thanks [@glpat-aaaaaaaaaaaaaaaa](https://github.com/glpat-aaaaaaaaaaaaaaaa)! - Fix.`,
    ],
  ];
  for (const [name, line] of cases) {
    writeFileSync(join(r.dir, "CHANGELOG.md"), base(line));
    const found = check(r.dir, previous);
    assert.equal(found.status, 1, `${name}: ${found.output}`);
  }
});

test("more kinds of key are refused by kind, and an assigned secret is seen in any case, after a prefix, and before a colon", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  // Each value is put together here, so that no secret shape is written into this file.
  const cases: [string, string, string][] = [
    ["live.md", ["sk", "_live_0123456789abcdef0123"].join(""), "a token or key"],
    ["gitlab.md", ["gl", "pat-0123456789abcdef0123"].join(""), "a token or key"],
    ["npm.md", ["np", "m_0123456789abcdef0123456789abcdef0123"].join(""), "a token or key"],
    ["pypi.md", ["py", "pi-0123456789abcdef01234567"].join(""), "a token or key"],
    ["hub.md", ["h", "f_0123456789abcdef0123456789"].join(""), "a token or key"],
    ["prefixed.md", ["DB_PASSWORD", "=0123456789abcdef0123456789"].join(""), "an assigned secret"],
    ["lower.md", "password: 0123456789abcdef0123456789", "an assigned secret"],
  ];
  await r.commit("add fragments", {
    ...Object.fromEntries(cases.map(([name, value]) => [`changelog/2026-12-16-${name}`, text(value)])),
  });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  for (const [name, value, kind] of cases) {
    assert.ok(found.output.includes(`changelog/2026-12-16-${name}:5: ${kind} is not published in the changelog`), found.output);
    assert.equal(found.output.includes(value), false, found.output);
  }
});

test("on a line that holds a secret, the finding shows nothing of the line", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  // A password in an address written without a scheme. The link rule alone would print the part after the at sign.
  const account = ["jane:", "s3cretpass@example.org"].join("");
  await r.commit("add a fragment", { [FRAGMENT_FILE]: text(`Write to ${account} for access.`) });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  assert.ok(found.output.includes(`${FRAGMENT_FILE}:5: a password in a URL is not published`), found.output);
  assert.equal(found.output.includes("s3cretpass"), false, found.output);
  assert.equal(found.output.includes("found"), false, found.output);
});

test("a quoted name and a name after a hyphen are assigned secrets too, and a word that merely ends in a key's name is none", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  const value = "0123456789abcdef0123456789";
  const flagged: [string, string][] = [
    ["quoted.md", `Set {"API_KEY": "${value}".`],
    ["header.md", `Send X-Api-Key: ${value} with it.`],
    ["flag.md", `Run with --api-key=${value} set.`],
    ["client.md", `It reads client-secret: ${value} from the file.`],
    ["token.md", `Pass access-token=${value} along.`],
  ];
  await r.commit("add fragments", {
    ...Object.fromEntries(flagged.map(([name, body]) => [`changelog/2026-12-16-${name}`, text(body)])),
    "changelog/2026-12-16-words.md": text("The monkey: institutional habit stays, and so does the task-management key."),
  });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  for (const [name] of flagged) {
    assert.ok(found.output.includes(`changelog/2026-12-16-${name}:5: an assigned secret is not published`), found.output);
  }
  assert.equal(found.output.includes("2026-12-16-words.md"), false, found.output);
  assert.equal(found.output.includes(value), false, found.output);
});

test("a hyphenated word that ends in a key's name and reads like an assignment is refused too, on purpose", async (t) => {
  const r = await repository(t);
  // The rule cannot tell "X-Api-Key: <value>" from this sentence, so it refuses both. The README says how to write around it.
  await r.commit("add a fragment", {
    "changelog/2026-12-16-sort.md": "---\ntype: improvement\n---\n\nThe sort-key: alphabetical-ordering is now the default.\n",
  });
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  assert.ok(found.output.includes("changelog/2026-12-16-sort.md:5: an assigned secret is not published"), found.output);
});

test("with CHANGELOG_AT the files are read as that commit holds them, not as the working tree has them", async (t) => {
  const r = await repository(t);
  const text = (body: string) => `---\ntype: fix\n---\n\n${body}\n`;
  const token = ["gh", "p_0123456789abcdef0123456789abcdef"].join("");
  const committed = await r.commit("add a token", { [FRAGMENT_FILE]: text(token) });
  // The repair is in the working tree only, so a push of that commit would still publish the token.
  writeFileSync(join(r.dir, FRAGMENT_FILE), FRAGMENT);
  assert.equal(check(r.dir, committed).status, 0);
  const at = check(r.dir, undefined, committed);
  assert.equal(at.status, 1);
  assert.ok(at.output.includes(`${FRAGMENT_FILE}:5: a token or key is not published`), at.output);
  assert.equal(at.output.includes(token), false, at.output);
  const refused = check(r.dir, undefined, "not-a-commit");
  assert.equal(refused.status, 1);
  assert.ok(refused.output.includes("rev-parse"), refused.output);
});

test("a push to master that changes the repository passes with a fragment and is named without one", async (t) => {
  const r = await repository(t);
  const added = await r.commit("add a fragment", { "src/a.ts": CODE(2), [FRAGMENT_FILE]: FRAGMENT });
  assert.equal(check(r.dir, r.first).status, 0);
  await r.commit("change code", { "src/a.ts": CODE(3) });
  const found = check(r.dir, added);
  assert.equal(found.status, 1);
  assert.match(found.output, /since \w+, 1 commit\(s\) add no changelog fragment: \w+ "change code"\. Add changelog/u);
});

test("a push that only repairs fragments passes: it edits one, edits the README, or repairs a wrong name", async (t) => {
  const r = await repository(t);
  let previous = await r.commit("add a fragment", { "src/a.ts": CODE(2), [FRAGMENT_FILE]: FRAGMENT });
  await r.commit("repair the text", { [FRAGMENT_FILE]: FRAGMENT.replace("retries", "resumes") });
  assert.equal(check(r.dir, previous).status, 0);
  previous = await r.commit("document the format", { "changelog/README.md": "# Changelog fragments\n\nMore.\n" });
  assert.equal(check(r.dir, previous).status, 0);
  previous = await r.commit("wrong name", { [FRAGMENT_FILE]: null, "changelog/renamed.md": FRAGMENT });
  await r.commit("repair the name", { "changelog/renamed.md": null, "changelog/2026-12-16-renamed.md": FRAGMENT });
  assert.equal(check(r.dir, previous).status, 0);
});

test("a change outside changelog/ that only edits an old fragment fails and says that a new fragment is needed", async (t) => {
  const r = await repository(t);
  const previous = await r.commit("add a fragment", { "src/a.ts": CODE(2), [FRAGMENT_FILE]: FRAGMENT });
  await r.commit("change code", { "src/a.ts": CODE(3), [FRAGMENT_FILE]: FRAGMENT.replace("retries", "resumes") });
  const found = check(r.dir, previous);
  assert.equal(found.status, 1);
  assert.match(found.output, /They edit a fragment but add none/u);
});

test("a push that removes a fragment fails unless it adds one, also next to code, another fragment, or the README", async (t) => {
  const r = await repository(t);
  let previous = await r.commit("add a fragment", { "src/a.ts": CODE(2), [FRAGMENT_FILE]: FRAGMENT });
  await r.commit("remove it", { [FRAGMENT_FILE]: null });
  assert.equal(check(r.dir, previous).status, 1);
  previous = await r.commit("add it again", { [FRAGMENT_FILE]: FRAGMENT });
  await r.commit("remove it and change code", { [FRAGMENT_FILE]: null, "src/a.ts": CODE(3) });
  assert.equal(check(r.dir, previous).status, 1);
  previous = await r.commit("add it beside another", { [FRAGMENT_FILE]: FRAGMENT, "changelog/2026-12-16-other.md": FRAGMENT });
  await r.commit("remove it and edit the other", {
    [FRAGMENT_FILE]: null,
    "changelog/2026-12-16-other.md": FRAGMENT.replace("retries", "resumes"),
  });
  const beside = check(r.dir, previous);
  assert.equal(beside.status, 1);
  assert.match(
    beside.output,
    /add no changelog fragment: \w+ "remove it and edit the other"\. They remove a fragment without adding one\./u,
  );
  previous = await r.commit("add it once more", { [FRAGMENT_FILE]: FRAGMENT });
  await r.commit("remove it and edit the README", { [FRAGMENT_FILE]: null, "changelog/README.md": "# Changelog\n" });
  const documented = check(r.dir, previous);
  assert.equal(documented.status, 1);
  assert.match(
    documented.output,
    /add no changelog fragment: \w+ "remove it and edit the README"\. They remove a fragment without adding one\./u,
  );
});

test("a fragment that a range adds and deletes again does not count, and a range with no commits passes", async (t) => {
  const r = await repository(t);
  await r.commit("add a fragment", { "src/a.ts": CODE(2), [FRAGMENT_FILE]: FRAGMENT });
  const removed = await r.commit("remove it", { [FRAGMENT_FILE]: null });
  assert.equal(check(r.dir, r.first).status, 1);
  assert.equal(check(r.dir, removed).status, 0);
});

test("without origin/master and without CHANGELOG_SINCE the check says so in its own words", async (t) => {
  const r = await repository(t);
  await git(r.dir, "update-ref", "-d", "refs/remotes/origin/master");
  const found = check(r.dir);
  assert.equal(found.status, 1);
  assert.match(found.output, /origin\/master is not available here/u);
});

test("Dependabot's commits pass alone, its name with another email does not, and a mixed push names only the human commit", async (t) => {
  const r = await repository(t);
  const bot = await r.commit("Bump the actions group", { "package.json": "{}\n" }, DEPENDABOT);
  assert.equal(check(r.dir, r.first).status, 0);
  const named = await r.commit("Bump the lockfile", { "package.json": '{ "v": 2 }\n' }, "dependabot[bot] <nobody@example.org>");
  assert.equal(check(r.dir, bot).status, 1);
  await r.commit("Bump the dev dependencies", { "package.json": '{ "v": 3 }\n' }, DEPENDABOT);
  await r.commit("change code", { "src/a.ts": CODE(2) });
  const mixed = check(r.dir, named);
  assert.equal(mixed.status, 1);
  assert.match(mixed.output, /since \w+, 1 commit\(s\) add no changelog fragment: \w+ "change code"\./u);
  assert.doesNotMatch(mixed.output, /Bump/u);
});

test("CHANGELOG_SINCE that is not a commit before HEAD fails in its own words", async (t) => {
  const r = await repository(t);
  await git(r.dir, "checkout", "-q", "--orphan", "elsewhere");
  await r.commit("on another root", { "other.txt": "x\n" });
  const outside = await r.head();
  await git(r.dir, "checkout", "-q", "master");
  for (const value of ["0".repeat(40), "--upload-pack=x", outside]) {
    const found = check(r.dir, value);
    assert.equal(found.status, 1);
    assert.match(found.output, /CHANGELOG_SINCE \(.+\) is not a commit before HEAD\. The workflow sets it/u);
  }
});

test("a pull request checkout is flagged without a fragment and passes with one, also after master moved on", async (t) => {
  const r = await repository(t);
  await git(r.dir, "checkout", "-q", "-b", "feature/pr");
  await r.commit("pull request work", { "src/a.ts": CODE(2) });
  const merge = async () => {
    await git(r.dir, "checkout", "-q", "--detach", "origin/master");
    await git(r.dir, "merge", "-q", "--no-ff", "-m", "Merge pull request #9 from feature/pr", "feature/pr");
    return r.head();
  };
  // A pull request leaves CHANGELOG_SINCE empty: the check compares with origin/master.
  assert.equal(check(r.dir, "").status, 1);
  await git(r.dir, "checkout", "-q", "feature/pr");
  await r.commit("add a fragment", { [FRAGMENT_FILE]: FRAGMENT });
  const merged = await merge();
  assert.equal(check(r.dir, "").status, 0);
  await git(r.dir, "checkout", "-q", "master");
  await r.commit("master moved on", { "src/a.ts": CODE(3) });
  await r.origin();
  await git(r.dir, "checkout", "-q", "--detach", merged);
  assert.equal(check(r.dir, "").status, 0);
});

test("a feature branch is flagged without a fragment on its push and in a local run", async (t) => {
  const r = await repository(t);
  await git(r.dir, "checkout", "-q", "-b", "feature/work");
  await r.commit("feature work", { "src/a.ts": CODE(2) });
  // A push to a feature branch leaves CHANGELOG_SINCE empty; a local run has no such variable.
  assert.equal(check(r.dir, "").status, 1);
  assert.equal(check(r.dir).status, 1);
  await r.commit("add a fragment", { [FRAGMENT_FILE]: FRAGMENT });
  assert.equal(check(r.dir, "").status, 0);
  assert.equal(check(r.dir).status, 0);
});

test("a branch without a fragment that is merged locally is flagged with its own commit", async (t) => {
  const r = await repository(t);
  await git(r.dir, "checkout", "-q", "-b", "feature/merged");
  await r.commit("merged work", { "src/a.ts": CODE(2) });
  await git(r.dir, "checkout", "-q", "master");
  await git(r.dir, "merge", "-q", "--no-ff", "-m", "Merge branch 'feature/merged'", "feature/merged");
  const found = check(r.dir, r.first);
  assert.equal(found.status, 1);
  assert.match(found.output, /since \w+, 1 commit\(s\) add no changelog fragment: \w+ "merged work"/u);
});
