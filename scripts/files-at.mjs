import { execFileSync } from "node:child_process";

const LIMIT = 64 * 1024 * 1024;

/**
 * What `commit` holds in each of `paths`, in the order of `paths`, as git stores the files. One git call reads them
 * all: `git cat-file --batch` answers each `<commit>:<path>` on standard input with a header line and then the content.
 * A path the commit does not hold stops the reading: that answer has no size, and reading on would give every later
 * path the wrong content.
 */
export function filesAt(repo, commit, paths) {
  if (0 === paths.length) return [];
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repo,
    input: `${paths.map((path) => `${commit}:${path}`).join("\n")}\n`,
    maxBuffer: LIMIT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const files = [];
  let at = 0;
  for (const path of paths) {
    // `<name> <type> <size>`, then the content, then one newline.
    const end = out.indexOf(10, at);
    const header = out.subarray(at, end).toString("utf8").split(" ");
    if ("blob" !== header[1] || !/^\d+$/u.test(header[2] ?? "")) {
      throw new Error(`${commit.slice(0, 10)} holds no file ${path}: git answered ${header.join(" ")}`);
    }
    const size = Number(header[2]);
    files.push(out.subarray(end + 1, end + 1 + size));
    at = end + 1 + size + 1;
  }
  return files;
}

/**
 * The paths a commit touched, as its first parent did not hold them. A merge is read against its first parent. A
 * deletion is left out, because the commit no longer holds that file.
 */
export function touchedAt(repo, commit) {
  return execFileSync(
    "git",
    ["diff-tree", "--root", "-m", "--first-parent", "-r", "--name-only", "-z", "--no-commit-id", "--diff-filter=d", commit],
    { cwd: repo, encoding: "utf8", maxBuffer: LIMIT, stdio: ["inherit", "pipe", "pipe"] },
  )
    .split("\0")
    .filter((path) => "" !== path);
}
