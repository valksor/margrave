import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkMacAcl, controlledDirectory, inventoryTree } from "./prepare-tree.ts";
import type { TreeEntry } from "./prepare-tree.ts";
import { esc, parsePreparationReport, runRipwire } from "./safety-runner.ts";
import { scanShapes } from "./skill-shape.ts";
import { lstatOrMissing, MargraveError, sha256, UsageError } from "./store-files.ts";

const OVERSIZE = "SCAN-INCOMPLETE:line-oversize";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function selectedJson(paths: readonly string[]): Set<string> {
  const selected = new Set<string>();
  for (const file of paths) {
    if (path.isAbsolute(file) || file.includes("\0") || file.split(path.sep).includes("..") || ".json" !== path.extname(file)) {
      throw new UsageError(`--wrap-json requires a relative JSON file path: ${file}`);
    }
    const relative = path.normalize(file);
    if (selected.has(relative)) throw new UsageError(`JSON file was selected more than once: ${relative}`);
    selected.add(relative);
  }
  return selected;
}

function describeFile(bytes: Buffer): { digest: string; bytes: number; longestLine: number } {
  let longestLine = 0;
  let size = 0;
  for (const byte of bytes) {
    if (0x0a === byte) size = 0;
    else longestLine = Math.max(longestLine, ++size);
  }
  return { digest: sha256(bytes), bytes: bytes.length, longestLine };
}

function withoutJsonSpace(json: string): string {
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"|[ \t\r\n]+/gu, (token) => (token.startsWith('"') ? token : ""));
}

async function wrapJson(root: string, relative: string, entry: TreeEntry) {
  const file = path.join(root, relative);
  const bytes = await readFile(file);
  const before = describeFile(bytes);
  let text: string;
  try {
    text = utf8.decode(bytes);
    JSON.parse(text);
  } catch (error) {
    throw new MargraveError(`prepare requires valid UTF-8 JSON: ${relative}`, { cause: error });
  }
  const wrapped = text.replace(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]/gu, (token, offset: number) =>
    token.startsWith('"') || "\n" === text[offset + 1] ? token : `${token}\n`,
  );
  if (before.digest !== entry.digest || withoutJsonSpace(text) !== withoutJsonSpace(wrapped)) {
    throw new MargraveError(`JSON data changed while wrapping: ${relative}`);
  }
  const updated = Buffer.from(wrapped);
  await chmod(file, entry.mode | 0o200);
  await writeFile(file, updated);
  await chmod(file, entry.mode);
  return { path: relative, before, after: describeFile(updated) };
}

const treeHash = (entries: ReadonlyMap<string, TreeEntry>): string => sha256(JSON.stringify([...entries]));

async function verifyTree(dir: string, uid: number, expected: string): Promise<void> {
  if (treeHash(await inventoryTree(dir, uid)) !== expected) throw new MargraveError(`prepare found a tree that changed: ${dir}`);
}

function selectedFinding(locator: string, files: ReadonlySet<string>): boolean {
  const colon = locator.lastIndexOf(":");
  const line = locator.slice(colon + 1);
  return /^[1-9][0-9]*$/u.test(line) && Number.isSafeInteger(Number(line)) && files.has(locator.slice(0, colon));
}

async function requirePreparationScan(dir: string, count: number, allowed: ReadonlySet<string>): Promise<void> {
  // First, because its message names the folder. ripwire only reports a different file count for a folder that it skips.
  const [shape] = await scanShapes(dir, null);
  if (shape !== undefined)
    throw new MargraveError(`prepare refused ${shape.rule} at ${esc(path.relative(dir, shape.abs))}:${shape.line} (${shape.why})`);
  const scan = await runRipwire(dir);
  if (scan.missing) throw new MargraveError("prepare requires the vendored Ripwire scanner");
  if (scan.refusal !== undefined) throw new MargraveError(scan.refusal);
  const report = parsePreparationReport(scan.stdout, scan.code);
  if (report === undefined) throw new MargraveError(`prepare requires a complete Ripwire report (exit ${scan.code})`);
  if (report.files !== count) {
    throw new MargraveError(`Ripwire reported ${report.files} scanned files. Expected ${count}. Check for directories Ripwire skips.`);
  }
  for (const row of report.rows) {
    if (row.rule !== OVERSIZE || !selectedFinding(row.p, allowed)) {
      throw new MargraveError(`prepare refused a Ripwire finding: ${esc(row.rule)} at ${esc(row.p)}`);
    }
  }
}

async function publishPack(candidate: string, output: string, name: string): Promise<string> {
  await mkdir(output, { mode: 0o700 });
  const prepared = path.join(output, name);
  try {
    await checkMacAcl([output]);
    await rename(candidate, prepared);
    return prepared;
  } catch (error) {
    await rmdir(output);
    throw error;
  }
}

export async function preparePack(input: string, destination: string, jsonPaths: readonly string[]) {
  const uid = process.getuid?.();
  if (uid === undefined) throw new MargraveError("prepare requires POSIX file ownership");
  const selected = selectedJson(jsonPaths);
  const source = await controlledDirectory(path.resolve(input), uid);
  const requested = path.resolve(destination);
  const parent = await controlledDirectory(path.dirname(requested), uid);
  const output = path.join(parent, path.basename(requested));
  if (output === source || output.startsWith(source + path.sep) || source === path.parse(source).root) {
    throw new MargraveError("prepare requires an output directory outside the source");
  }
  if (await lstatOrMissing(output)) throw new MargraveError(`prepare output already exists: ${output}`);
  const parentStat = await lstat(parent);
  const entries = await inventoryTree(source, uid);
  for (const file of selected) {
    if (null == entries.get(file)?.digest) throw new MargraveError(`selected JSON file is missing: ${file}`);
  }
  const originalHash = treeHash(entries);
  const count = [...entries.values()].filter((entry) => null !== entry.digest).length;
  const stage = await mkdtemp(path.join(parent, ".margrave-prepare-"));
  try {
    await checkMacAcl([stage]);
  } catch (error) {
    // The stage is still empty. Recursive removal may require permission to inspect its ACL.
    await rmdir(stage);
    throw error;
  }
  const candidate = path.join(stage, "pack");
  const directories: string[] = [];
  let prepared: string | undefined;
  try {
    await inventoryTree(source, uid, { root: candidate, directories });
    await verifyTree(source, uid, originalHash);
    await verifyTree(candidate, uid, originalHash);
    await requirePreparationScan(candidate, count, new Set([...selected].map((file) => path.join(candidate, file))));
    await verifyTree(candidate, uid, originalHash);
    const files = [];
    for (const file of selected) {
      const entry = entries.get(file)!;
      const result = await wrapJson(candidate, file, entry);
      entries.set(file, { ...entry, digest: result.after.digest });
      files.push(result);
    }
    const preparedHash = treeHash(entries);
    await verifyTree(candidate, uid, preparedHash);
    await requirePreparationScan(candidate, count, new Set());
    await verifyTree(candidate, uid, preparedHash);
    const currentParent = await lstat(await controlledDirectory(parent, uid));
    if (currentParent.dev !== parentStat.dev || currentParent.ino !== parentStat.ino)
      throw new MargraveError("prepare output parent changed");
    prepared = await publishPack(candidate, output, path.basename(source));
    return { source, prepared, originalHash, preparedHash, files };
  } finally {
    if (prepared === undefined) {
      for (const directory of directories) await chmod(directory, 0o700);
    }
    await rm(stage, { recursive: true, force: true });
  }
}
