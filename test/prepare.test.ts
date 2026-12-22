import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import fsp, { chmod, mkdir, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { mock } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { preparePack } from "../src/prepare.ts";
import { PINNED_RIPWIRE } from "../src/safety-runner.ts";
import { sha256 } from "../src/store-files.ts";
import { indexRows, runCli, skillMd, tmp, withPath } from "./helpers.ts";

const catalog = String.raw`{"subject":"object: {braces}, comma, escaped \"quote\"", "id":9007199254740993123,"id":1,"escape":"\u0041"}`;
const selected = "data/catalog.json";
const clean = '<skillscan schema="ripwire.scan-skills/v1" files="4" findings="0" verdict="clean"></skillscan>';

function finding(file = selected, line = "1", rule = "SCAN-INCOMPLETE:line-oversize"): string {
  return clean.replace(
    'findings="0" verdict="clean">',
    `findings="1" verdict="critical"><f p="@ROOT@/${file}:${line}" rule="${rule}" sev="critical"/>`,
  );
}

async function fixture(t: TestContext) {
  const root = await tmp("mg-prepare-");
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "source");
  const output = path.join(root, "prepared");
  const home = path.join(root, "store");
  await mkdir(path.join(source, "data"), { recursive: true });
  await mkdir(home);
  const files = {
    "SKILL.md": skillMd("example", "Preparation fixture"),
    [selected]: catalog,
    "data/other.json": '{\n"rows":\n[\n1,\n2]\n}\n',
    "notes.txt": "keep this file\n",
  };
  for (const [file, contents] of Object.entries(files)) await writeFile(path.join(source, file), contents);
  await chmod(path.join(source, "notes.txt"), 0o755);
  return { root, source, output, home };
}

async function scanner(root: string, steps: { xml: string; code?: number; before?: string }[], version = PINNED_RIPWIRE): Promise<string> {
  const bin = path.join(root, "scanner");
  await mkdir(bin);
  await writeFile(path.join(bin, "VERSION"), version);
  const cases: string[] = [];
  for (const [index, step] of steps.entries()) {
    await writeFile(path.join(bin, `report-${index}`), step.xml);
    cases.push(`${index}) ${step.before ?? ":"}; sed "s|@ROOT@|$root|g" "$bin/report-${index}"; exit ${step.code ?? 0} ;;`);
  }
  await writeFile(
    path.join(bin, "ripwire"),
    `#!/bin/sh
set -eu
bin=$(dirname "$0")
root=\${2#--scan-skills=}
n=0
if test -f "$bin/count"; then n=$(cat "$bin/count"); fi
printf '%s\n' "$((n+1))" > "$bin/count"
case "$n" in
${cases.join("\n")}
*) cat "$bin/report-0" ;;
esac
`,
    { mode: 0o755 },
  );
  return bin;
}

const prepArgs = (source: string, output: string, ...paths: string[]): string[] => [
  "prepare",
  source,
  "--output",
  output,
  ...(paths.length ? paths : [selected]).flatMap((file) => ["--wrap-json", file]),
];

test("prepare direct wraps selected JSON and preserves source bytes and file modes", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: finding(), code: 2 }, { xml: clean }]);
  const result = await withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected]));
  assert.equal(result.source, source);
  assert.equal(result.prepared, path.join(output, "source"));
  assert.notEqual(result.originalHash, result.preparedHash);
  const wrapped = await readFile(path.join(result.prepared, selected), "utf8");
  assert.equal(wrapped.replaceAll("\n", ""), catalog);
  assert.deepEqual(JSON.parse(wrapped), JSON.parse(catalog));
  assert.equal(await readFile(path.join(source, selected), "utf8"), catalog);
  assert.equal(result.files[0]?.before.digest, sha256(catalog));
  assert.equal(result.files[0]?.after.digest, sha256(wrapped));
  assert.ok(result.files[0].after.longestLine < result.files[0].before.longestLine);
  assert.equal((await stat(path.join(result.prepared, "notes.txt"))).mode & 0o777, 0o755);
});

test("prepare direct rejects invalid selections and unsafe destinations", async (t) => {
  const { source, output } = await fixture(t);
  for (const files of [["/absolute.json"], ["../escape.json"], ["data/file.txt"], ["data/catalog.json", "data/./catalog.json"]]) {
    await assert.rejects(preparePack(source, output, files), /relative JSON file path|selected more than once/u);
  }
  await assert.rejects(preparePack(source, output, ["missing.json"]), /selected JSON file is missing/u);
  await assert.rejects(preparePack(source, path.join(source, "output"), [selected]), /output directory outside the source/u);
  await mkdir(output);
  await assert.rejects(preparePack(source, output, [selected]), /output already exists/u);
});

test("prepare direct rejects invalid JSON and invalid UTF-8 before publication", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: clean }]);
  for (const bytes of [
    Buffer.from("{broken"),
    Buffer.from([0xff, 0x7b, 0x7d]),
    Buffer.concat([Buffer.from('{"value":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"value":1}')]),
  ]) {
    await writeFile(path.join(source, selected), bytes);
    await assert.rejects(
      withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected])),
      /requires valid UTF-8 JSON/u,
    );
    assert.equal(existsSync(output), false);
  }
});

test("prepare direct retains existing JSON line breaks and string contents", async (t) => {
  const { root, source, output } = await fixture(t);
  const formatted = '{\n  "text": "spaces, {and} \\"quotes\\"",\n  "list": [1, 2]\n}\n';
  await writeFile(path.join(source, selected), formatted);
  const bin = await scanner(root, [{ xml: clean }, { xml: clean }]);
  const result = await withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected]));
  const wrapped = await readFile(path.join(result.prepared, selected), "utf8");
  assert.deepEqual(JSON.parse(wrapped), JSON.parse(formatted));
  assert.ok(wrapped.startsWith("{\n  "));
  assert.doesNotMatch(wrapped, /\n\n/u);
});

test("prepare direct refuses a finding of margrave's own checks", async (t) => {
  const { root, source, output } = await fixture(t);
  await writeFile(path.join(source, "tool"), Buffer.from("7f454c4602010100", "hex"));
  const bin = await scanner(root, [{ xml: clean.replace('files="4"', 'files="5"') }]);
  await assert.rejects(
    withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected])),
    { message: "prepare refused MARGRAVE:native-executable at tool:1 (a compiled program cannot be reviewed as text)" },
  );
  assert.equal(existsSync(output), false);
});

test("prepare direct refuses incomplete scans, wrong counts, and unrelated findings", async (t) => {
  for (const [xml, code, message] of [
    ["not a report", 2, /requires a complete Ripwire report/u],
    [clean.replace('files="4"', 'files="3"'), 0, /reported 3 scanned files.*Expected 4/u],
    [finding("data/other.json"), 2, /refused a Ripwire finding/u],
    [finding(selected, "0"), 2, /refused a Ripwire finding/u],
    [finding(selected, "01"), 2, /refused a Ripwire finding/u],
    [finding(selected, "1 "), 2, /refused a Ripwire finding/u],
    [finding(selected, "9007199254740992"), 2, /refused a Ripwire finding/u],
    [finding(selected, "1", "EXFILTRATE:fixture"), 2, /refused a Ripwire finding/u],
  ] as const) {
    const { root, source, output } = await fixture(t);
    const bin = await scanner(root, [{ xml, code }]);
    await assert.rejects(
      withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected])),
      message,
    );
    assert.equal(existsSync(output), false);
  }
});

test("prepare direct refuses a missing or wrongly stamped scanner", async (t) => {
  const { root, source, output } = await fixture(t);
  const empty = path.join(root, "empty-bin");
  await mkdir(empty);
  await assert.rejects(
    withPath(empty, () => preparePack(source, output, [selected])),
    /requires the vendored Ripwire scanner/u,
  );
  const bin = await scanner(root, [{ xml: clean }], "wrong-version");
  await assert.rejects(
    withPath(bin, () => preparePack(source, output, [selected])),
    /not the pinned/u,
  );
  assert.equal(existsSync(output), false);
});

test("prepare wraps explicitly selected JSON and the ordinary install serves the verified bytes", async (t) => {
  const { root, source, output, home } = await fixture(t);
  const fakeBin = await scanner(root, [{ xml: finding(), code: 2 }, { xml: clean }, { xml: clean }, { xml: clean }, { xml: clean }]);
  const run = await runCli(prepArgs(source, output, selected, "data/other.json"), { home, fakeBin });
  assert.equal(run.code, 0, run.stderr);
  const result = JSON.parse(run.stdout) as Awaited<ReturnType<typeof preparePack>>;
  assert.equal(result.source, source);
  assert.equal(result.prepared, path.join(output, "source"));
  assert.notEqual(result.originalHash, result.preparedHash);
  const wrapped = await readFile(path.join(result.prepared, selected), "utf8");
  assert.equal(wrapped.replaceAll("\n", ""), catalog);
  assert.equal(await readFile(path.join(source, selected), "utf8"), catalog);
  assert.equal(result.files[0]?.before.digest, sha256(catalog));
  assert.equal(result.files[0]?.after.digest, sha256(wrapped));
  assert.ok(result.files[0].after.longestLine < result.files[0].before.longestLine);
  assert.equal(result.files[0]?.after.bytes, Buffer.byteLength(wrapped));
  assert.deepEqual(
    result.files.map((file) => file.path),
    [selected, "data/other.json"],
  );
  assert.match(await readFile(path.join(result.prepared, "data/other.json"), "utf8"), /"rows":\n\[\n1,\n2\]/u);
  assert.equal(await readFile(path.join(result.prepared, "notes.txt"), "utf8"), "keep this file\n");
  assert.equal((await stat(path.join(result.prepared, "notes.txt"))).mode & 0o777, 0o755);
  assert.deepEqual(await readdir(home), []);
  const install = await runCli(["install", result.prepared], { home, fakeBin });
  assert.equal(install.code, 0, install.stderr);
  const [entry] = indexRows(home);
  assert.ok(entry);
  const load = await runCli(["load", entry.id, "--revision", entry.hash, "--file", selected], { home, fakeBin });
  assert.deepEqual(load, { code: 0, stdout: wrapped, stderr: "" });
  const verification = await runCli(prepArgs(result.prepared, path.join(root, "verify"), selected, "data/other.json"), {
    home,
    fakeBin,
  });
  assert.equal(verification.code, 0, verification.stderr);
  assert.equal(JSON.parse(verification.stdout).originalHash, result.preparedHash);
});

test("prepare requires a destination and at least one named JSON file", async (t) => {
  const { source, output, home } = await fixture(t);
  for (const args of [[source], [source, "--output", output], [source, "--wrap-json", selected], prepArgs(source, "").slice(1)]) {
    const result = await runCli(["prepare", ...args], { home });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /expected prepare/u);
  }
});

test("prepare refuses invalid selections, links, unsafe ownership, and occupied or nested destinations", async (t) => {
  const { root, source, output, home } = await fixture(t);
  const fakeBin = await scanner(root, [{ xml: clean }, { xml: clean }]);
  const execute = (args: string[]) => runCli(args, { home, fakeBin });
  for (const files of [["/abs.json"], ["data/../catalog.json"], ["notes.txt"], [selected, `./${selected}`]]) {
    const result = await execute(prepArgs(source, output, ...files));
    assert.equal(result.code, 2, result.stderr);
  }
  for (const missing of ["data/missing.json", "data/directory.json"]) {
    if (missing.endsWith("directory.json")) await mkdir(path.join(source, missing));
    assert.match((await execute(prepArgs(source, output, missing))).stderr, /selected JSON file is missing/u);
  }
  for (const target of [source, path.join(source, "copy")]) {
    assert.match((await execute(prepArgs(source, target))).stderr, /outside the source/u);
  }
  await mkdir(output);
  assert.match((await execute(prepArgs(source, output))).stderr, /already exists/u);
  await rmdir(output);
  const link = path.join(root, "linked");
  await symlink(source, link);
  assert.match((await execute(prepArgs(link, output))).stderr, /requires a regular directory/u);
  const inside = path.join(source, "link.json");
  await symlink(path.join(source, selected), inside);
  assert.match((await execute(prepArgs(source, output))).stderr, /requires regular files and directories/u);
  await rm(inside);
  await chmod(path.join(source, selected), 0o666);
  assert.match((await execute(prepArgs(source, output))).stderr, /path under your control/u);
  await chmod(path.join(source, selected), 0o4644);
  assert.match((await execute(prepArgs(source, output))).stderr, /special permission bits/u);
  await chmod(path.join(source, selected), 0o644);
  await chmod(root, 0o777);
  try {
    assert.match((await execute(prepArgs(source, output))).stderr, /path under your control/u);
  } finally {
    await chmod(root, 0o700);
  }
});

test("prepare retains no pack after scanner and source refusals", async (t) => {
  const scenarios = [
    { name: "original finding", steps: [{ xml: finding(selected, "1", "INJECTION:fixture"), code: 2 }], error: /INJECTION:fixture/u },
    {
      name: "complete warning report for a selected oversized line",
      steps: [{ xml: finding().replace('verdict="critical"', 'verdict="warn"').replace('sev="critical"', 'sev="warn"'), code: 1 }],
      error: /complete Ripwire report \(exit 1\)/u,
    },
    {
      name: "warning alongside an allowed critical finding",
      steps: [
        {
          xml: finding()
            .replace('findings="1"', 'findings="2"')
            .replace("</skillscan>", `<f p="@ROOT@/${selected}:2" rule="SCAN-INCOMPLETE:line-oversize" sev="warn"/></skillscan>`),
          code: 2,
        },
      ],
      error: /complete Ripwire report/u,
    },
    { name: "unselected file", steps: [{ xml: finding("data/other.json"), code: 2 }], error: /line-oversize/u },
    { name: "zero line", steps: [{ xml: finding(selected, "0"), code: 2 }], error: /line-oversize/u },
    { name: "huge line number", steps: [{ xml: finding(selected, "9007199254740992"), code: 2 }], error: /line-oversize/u },
    {
      name: "candidate finding",
      steps: [
        { xml: finding(), code: 2 },
        { xml: finding(selected, "2", "INJECTION:fixture"), code: 2 },
      ],
      error: /INJECTION:fixture/u,
    },
    {
      name: "remaining long string",
      steps: [
        { xml: finding(), code: 2 },
        { xml: finding(), code: 2 },
      ],
      error: /line-oversize/u,
    },
    { name: "coverage", steps: [{ xml: clean.replace('files="4"', 'files="3"') }], error: /reported 3 scanned files/u },
    { name: "empty exit zero", steps: [{ xml: "" }], error: /complete Ripwire report/u },
    { name: "truncated exit zero", steps: [{ xml: clean.replace("</skillscan>", "") }], error: /complete Ripwire report/u },
    { name: "failed scanner", steps: [{ xml: clean, code: 3 }], error: /complete Ripwire report/u },
    { name: "wrong version", steps: [{ xml: clean }], version: "0.0.1", error: /not the pinned/u },
    { name: "malformed JSON", steps: [{ xml: clean }], contents: "{", error: /requires valid UTF-8 JSON/u },
    { name: "non-UTF-8 JSON", steps: [{ xml: clean }], contents: Buffer.from([0xff]), error: /requires valid UTF-8 JSON/u },
    { name: "staged original changed", steps: [{ xml: clean, before: 'echo changed >> "$root/notes.txt"' }], error: /tree that changed/u },
    {
      name: "staged candidate changed",
      steps: [{ xml: clean }, { xml: clean, before: 'echo changed >> "$root/notes.txt"' }],
      error: /tree that changed/u,
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (sub) => {
      const { root, source, output, home } = await fixture(sub);
      if (scenario.contents !== undefined) await writeFile(path.join(source, selected), scenario.contents);
      const fakeBin = await scanner(root, scenario.steps, scenario.version);
      const result = await runCli(prepArgs(source, output), { home, fakeBin });
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, scenario.error);
      assert.deepEqual((await readdir(root)).sort(), ["scanner", "source", "store"]);
      assert.deepEqual(await readdir(home), []);
    });
  }
});

test("prepare prints scanner findings on one line", async (t) => {
  const { root, source, output, home } = await fixture(t);
  const fakeBin = await scanner(root, [{ xml: finding("data/&#10;catalog.json", "1", "fixture&#9;rule"), code: 2 }]);
  const result = await runCli(prepArgs(source, output), { home, fakeBin });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /^[^\n]*fixture\\x09rule at [^\n]*data\/\\x0acatalog\.json:1\n$/u);
  assert.equal(existsSync(output), false);
});

test("prepare checks macOS ACLs on the source, ancestors, staging directory, and output", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: clean }, { xml: clean }]);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const realExecFile = promisify(childProcess.execFile);
  let listAcl: (file: string) => string = () => "";
  const execFile = Object.assign(childProcess.execFile.bind(childProcess), {
    [promisify.custom]: async (file: string, args: string[], options: Parameters<typeof realExecFile>[2]) => {
      if ("/bin/ls" !== file) return realExecFile(file, args, options);
      assert.deepEqual(args.slice(0, 2), ["-ldbenf", "--"]);
      assert.deepEqual(options, { env: { LC_ALL: "C" } });
      return { stdout: args.slice(2).map(listAcl).join(""), stderr: "" };
    },
  });
  mock.property(childProcess, "execFile", execFile);
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
  });
  const header = (file: string) => `drwx------   1 501 20 64 Nov 21 00:00 ${file}\n`;
  const prepare = () => withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => preparePack(source, output, [selected]));
  for (const unsafe of [
    (file: string) => file === path.dirname(root),
    (file: string) => file === path.join(source, selected),
    (file: string) => path.basename(file).startsWith(".margrave-prepare-"),
    (file: string) => file === output,
  ]) {
    listAcl = (file) => header(file) + (unsafe(file) ? " 0: everyone allow add_file,file_inherit\n" : "");
    await assert.rejects(prepare(), /ACL that grants mutation access/u);
    assert.deepEqual((await readdir(root)).sort(), ["scanner", "source", "store"]);
  }
  for (const incomplete of [() => "", () => " 0: everyone allow read\n", (file: string) => (file === source ? header(file) : "")]) {
    listAcl = incomplete;
    await assert.rejects(prepare(), /could not read macOS file ACLs/u);
  }
  listAcl = (file) => {
    if (path.basename(file).startsWith(".margrave-prepare-")) throw new Error("raw\nACL diagnostic");
    return header(file);
  };
  await assert.rejects(prepare(), { message: /^prepare could not read macOS file ACLs \(starting at [^\n]+\)$/u });
  assert.deepEqual((await readdir(root)).sort(), ["scanner", "source", "store"]);
  listAcl = (file) => header(file) + " 0: everyone deny delete\n 1: everyone allow read,readattr,file_inherit\n";
  await writeFile(path.join(bin, "count"), "0\n");
  assert.equal((await prepare()).prepared, path.join(output, "source"));
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  listAcl = () => assert.fail("Linux does not use macOS ACL output");
  await writeFile(path.join(bin, "count"), "0\n");
  await rm(output, { recursive: true });
  assert.equal((await prepare()).prepared, path.join(output, "source"));
});

test("prepare removes an empty stage with an inherited macOS ACL denial", { skip: "darwin" !== process.platform }, async (t) => {
  const { root, source, home } = await fixture(t);
  const parent = path.join(root, "output\nparent");
  await mkdir(parent);
  const output = path.join(parent, "prepared");
  const fakeBin = await scanner(root, [{ xml: clean }, { xml: clean }]);
  await promisify(childProcess.execFile)("/bin/chmod", ["+a", "group:everyone deny readsecurity,directory_inherit,only_inherit", parent]);
  const result = await runCli(prepArgs(source, output), { home, fakeBin });
  assert.equal(result.code, 1, result.stderr);
  assert.match(
    result.stderr,
    /^margrave: prepare could not read macOS file ACLs \(starting at [^\n]*output\\x0aparent\/\.margrave-prepare-[^\n]+\)\n$/u,
  );
  assert.deepEqual(await readdir(parent), []);
  await promisify(childProcess.execFile)("/bin/chmod", ["-N", parent]);
  const retryParent = path.join(root, "retry");
  await fsp.rename(parent, retryParent);
  const retry = await runCli(prepArgs(source, path.join(retryParent, "prepared")), { home, fakeBin });
  assert.equal(retry.code, 0, retry.stderr);
});

test("prepare preserves a concurrently created destination", async (t) => {
  const { root, source, output, home } = await fixture(t);
  const marker = path.join(output, "other-writer");
  const fakeBin = await scanner(root, [{ xml: clean }, { xml: clean, before: `mkdir "${output}"; printf 'theirs' > "${marker}"` }]);
  const result = await runCli(prepArgs(source, output), { home, fakeBin });
  assert.equal(result.code, 1, result.stderr);
  assert.equal(await readFile(marker, "utf8"), "theirs");
  assert.deepEqual(await readdir(output), ["other-writer"]);
  assert.deepEqual(await readdir(home), []);
});

test("prepare removes its reservation if the final move fails", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: clean }, { xml: clean }]);
  const failure = new Error("fixture rename failure");
  mock.method(fsp, "rename", () => Promise.reject(failure));
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => assert.rejects(preparePack(source, output, [selected]), failure));
  assert.deepEqual((await readdir(root)).sort(), ["scanner", "source", "store"]);
});

test("prepare requires the vendored scanner and POSIX ownership support", async (t) => {
  const { source, output, home } = await fixture(t);
  const missing = await runCli(prepArgs(source, output), { home, extra: { PATH: "/usr/bin:/bin" } });
  assert.equal(missing.code, 1, missing.stderr);
  assert.match(missing.stderr, /requires the vendored Ripwire scanner/u);
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid")!;
  Object.defineProperty(process, "getuid", { value: undefined });
  t.after(() => Object.defineProperty(process, "getuid", getuid));
  await assert.rejects(preparePack(source, output, [selected]), /requires POSIX file ownership/u);
});

test("prepare refuses a file that differs from its inventory when opened", async (t) => {
  const { source, output } = await fixture(t);
  const file = path.join(source, selected);
  const realOpen = fsp.open;
  mock.method(fsp, "open", (async (input: string, ...args: unknown[]) => {
    const handle = await (realOpen as (...values: unknown[]) => ReturnType<typeof realOpen>)(input, ...args);
    if (input === file) {
      const current = await handle.stat();
      current.ino += 1;
      mock.method(handle, "stat", () => Promise.resolve(current));
    }
    return handle;
  }) as typeof fsp.open);
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(preparePack(source, output, [selected]), /file that changed/u);
});

test("prepare refuses changed JSON bytes after the original scan", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: clean }]);
  const read = fsp.readFile;
  mock.method(fsp, "readFile", ((file: string, ...args: unknown[]) =>
    file.includes("/.margrave-prepare-") && file.endsWith(selected)
      ? Promise.resolve(Buffer.from('{"changed":true}'))
      : (read as (...values: unknown[]) => ReturnType<typeof read>)(file, ...args)) as typeof fsp.readFile);
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await withPath(`${bin}:${process.env["PATH"] ?? ""}`, () =>
    assert.rejects(preparePack(source, output, [selected]), /JSON data changed/u),
  );
});

test("prepare refuses a changed output parent before publication", async (t) => {
  const { root, source, output } = await fixture(t);
  const bin = await scanner(root, [{ xml: clean }, { xml: clean, before: 'touch "$bin/changed"' }]);
  const realLstat = fsp.lstat;
  mock.method(fsp, "lstat", (async (file: string, ...args: unknown[]) => {
    const info = await (realLstat as (...values: unknown[]) => Promise<Stats>)(file, ...args);
    if (file === root && existsSync(path.join(bin, "changed"))) info.ino += 1;
    return info;
  }) as typeof fsp.lstat);
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await withPath(`${bin}:${process.env["PATH"] ?? ""}`, () =>
    assert.rejects(preparePack(source, output, [selected]), /output parent changed/u),
  );
});

test("prepare checks the source again after copying", async (t) => {
  const { root, source, output } = await fixture(t);
  const file = path.join(source, selected);
  let reads = 0;
  const realOpen = fsp.open;
  mock.method(fsp, "open", (async (input: string, ...args: unknown[]) => {
    if (input === file && 2 === ++reads) await writeFile(file, '{"changed":true}');
    return (realOpen as (...values: unknown[]) => ReturnType<typeof realOpen>)(input, ...args);
  }) as typeof fsp.open);
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(preparePack(source, output, [selected]), /tree that changed/u);
  assert.deepEqual((await readdir(root)).sort(), ["source", "store"]);
});

test("interrupting the prepare process before publication leaves no installable pack", async (t) => {
  const { root, source, output, home } = await fixture(t);
  const fakeBin = await scanner(root, [{ xml: clean }, { xml: clean, before: 'kill -KILL "$PPID"' }]);
  const result = await runCli(prepArgs(source, output), { home, fakeBin });
  assert.equal(result.code, 1, result.stderr);
  assert.equal(existsSync(output), false);
  assert.deepEqual(await readdir(home), []);
});
