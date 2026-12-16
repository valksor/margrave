import { execFileSync } from "node:child_process";

/**
 * What `commit` holds in each of `paths`, in the order of `paths`, as git store the files. One git call reads them
 * all: `git cat-file --batch` answers each `<commit>:<path>` on standard input with a header line and then the content.
 */
export function filesAt(repo, commit, paths) {
  if (0 === paths.length) return [];
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repo,
    input: `${paths.map((path) => `${commit}:${path}`).join("\n")}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = [];
  let at = 0;
  for (const _ of paths) {
    // `<name> <type> <size>`, then the content, then one newline.
    const end = out.indexOf(10, at);
    const size = Number(out.subarray(at, end).toString("utf8").split(" ")[2]);
    files.push(out.subarray(end + 1, end + 1 + size));
    at = end + 1 + size + 1;
  }
  return files;
}
