import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { PINNED_RIPWIRE, VENDORED_RIPWIRE, esc } from "../src/safety-runner.ts";
import { completeReport, describeUnscanned, parsePreparationReport, parseScanXml, runRipwire } from "../src/safety-runner.ts";

import { MargraveError } from "../src/store.ts";
import {
  ROOT,
  NO_VENDOR,
  calls,
  opts,
  scanDir,
  scanWithRipwire,
  scriptedRipwire,
  stamp,
  standIn,
  tmp,
  withPath,
  withScripted,
  xml,
} from "./helpers.ts";

const ENSURE = path.join(ROOT, "scripts", "ensure-ripwire.mjs");

test("parser reads attributes in any order and unescapes named and numeric entities", () => {
  const out = parseScanXml(
    xml(
      'verdict="critical" findings="2" files="3"',
      '<f sev="critical" rule="A:b" p="/r/a &amp; b &lt;x&gt; &quot;q&quot; &apos;s&apos;.md:7"/>' +
        '<f p="/r/&#65;&#x42;.md:9" sev="warn" rule="C:d"/>',
    ),
    2,
  );
  assert.ok(out.ok);
  assert.deepEqual(out.rows, [
    { p: `/r/a & b <x> "q" 's'.md:7`, rule: "A:b", sev: "critical" },
    { p: "/r/AB.md:9", rule: "C:d", sev: "warn" },
  ]);
});

test("parser unescapes once: &amp;quot; stays the text &quot;", () => {
  const out = parseScanXml(xml('findings="1" verdict="warn"', '<f p="/r/&amp;quot;.md:1" rule="R" sev="warn"/>'), 1);
  assert.ok(out.ok);
  assert.equal(out.rows[0]?.p, "/r/&quot;.md:1");
});

test("parser accepts whitespace before equals and uses the first root and finding rows", () => {
  const input = `<unrelated findings="99"/><skillscan findings ="1" verdict\t= 'warn'><unrelated p="ignored"/><f p ="/r/a.md:1" rule\t= 'R' sev ="warn"/></skillscan><skillscan findings="0" verdict="critical"/>`;
  assert.deepEqual(parseScanXml(input, 1), { ok: true, rows: [{ p: "/r/a.md:1", rule: "R", sev: "warn" }] });
});

test("parser keeps a ':' in the path (the line is after the last ':')", () => {
  const out = parseScanXml(xml('findings="1" verdict="warn"', '<f p="/r/a:b:c.md:12" rule="R" sev="warn"/>'), 1);
  assert.ok(out.ok);
  assert.equal(out.rows[0]?.p, "/r/a:b:c.md:12");
});

test("parser treats warn as warn and every other severity as critical", () => {
  const out = parseScanXml(
    xml(
      'findings="4" verdict="critical"',
      ["warn", "high", "error", "whatever"].map((s) => `<f p="/r/a.md:1" rule="R" sev="${s}"/>`).join(""),
    ),
    2,
  );
  assert.ok(out.ok);
  assert.deepEqual(
    out.rows.map((r) => r.sev),
    ["warn", "critical", "critical", "critical"],
  );
});

test("parser fails closed: no root, count mismatch, CRITICAL without a critical row, WARN without a row", () => {
  const row = '<f p="/r/a.md:1" rule="R" sev="warn"/>';
  const cases: [string, number, RegExp][] = [
    ["no xml at all", 2, /no <skillscan>/u],
    [xml('findings="2" verdict="warn"', row), 1, /declared findings="2" but 1/u],
    [xml('verdict="warn"', row), 1, /declared findings=""/u],
    [xml('findings="1" verdict="warn"', row), 2, /no critical finding row/u],
    [xml('findings="1" verdict="critical"', row), 1, /no critical finding row/u],
    [xml('findings="0" verdict="warn"', ""), 1, /no finding row/u],
  ];
  for (const [input, code, re] of cases) {
    const out = parseScanXml(input, code);
    assert.equal(out.ok, false, input);
    assert.ok(!out.ok && re.test(out.reason), `${input} -> ${out.ok ? "ok" : out.reason}`);
  }
  // the other direction: complete output parses
  assert.ok(parseScanXml(xml('findings="1" verdict="warn"', row), 1).ok);
  assert.ok(parseScanXml('<skillscan files="1" findings="0" verdict="clean"/>', 0).ok);
});

test("esc shows control characters and DEL as \\xNN and leaves other text alone", () => {
  assert.equal(esc("a\u001b[31mb\u007f\u0085\nc é"), "a\\x1b[31mb\\x7f\\x85\\x0ac é");
});

test("reviewed exceptions require a complete critical report", () => {
  const row = '<f p="/r/a.md:1" rule="R" sev="critical"/>';
  const valid = xml('findings="1" verdict="critical"', row);
  assert.equal(completeReport(`<!--scanner schema-->\n${valid}`, 1, "critical"), true);
  assert.equal(completeReport(` \n<!-- first -->\n<!-- second --> \n${valid.replace("><f", "> \n <f")} \n`, 1, "critical"), true);
  assert.equal(completeReport(valid.replace("</skillscan>", " \n</skillscan>"), 1, "critical"), true);
  assert.equal(completeReport(valid.replace('sev="critical"', 'sev="warn"'), 1, "critical"), true);
  for (const bad of [
    "",
    `<!--\u0001-->${valid}`,
    `prefix${valid}`,
    valid.replace("<skillscan ", "<other "),
    valid.replace("><f", "/><f"),
    valid.replace("<f ", "<other "),
    valid.replace("</skillscan>", "<!-- hidden --></skillscan>"),
    '<skillscan findings="1" verdict="critical"/>',
    xml('findings="1" verdict="warn"', row),
    xml('findings="1" verdict="critical"', "<other/>"),
    xml('findings="1" verdict="critical"', row.replace("/>", ">")),
    xml('findings="1" verdict="critical"', `unexpected${row}`),
    xml('findings="1" verdict="critical"', row.replace('sev="critical"', 'sev="unknown"')),
    xml('findings="1" verdict="critical" unexpected', row),
    xml('findings="1" verdict="critical" verdict="critical"', row),
    xml('findings="1" verdict="critical"', row.replace('rule="R"', 'rule=""')),
    xml('findings="1" verdict="critical"', row.replace(' sev="critical"', "")),
    xml('findings="1" verdict="critical"', row.replace(' sev="critical"', 'sev="critical"')),
    xml('findings="1" verdict="critical"', row.replace("/r/a.md", "/r/a\u0001.md")),
    xml('findings="1" verdict="critical"', row.replace("/r/a.md", "/r/a&#1;.md")),
    xml('findings="1" verdict="critical"', row.replace("/r/a.md", "/r/a&#1114112;.md")),
    xml('findings="1" verdict="critical"', row.replace("/r/a.md", "/r/a&unknown;.md")),
    valid.replace("</skillscan>", ""),
  ])
    assert.equal(completeReport(bad, 1, "critical"), false, bad);
  assert.equal(completeReport(valid, 2, "critical"), false);
});

test("preparation reports require the complete stock XML, file counts and matching exit status", () => {
  const clean = '<skillscan schema="ripwire.scan-skills/v1" files="2" findings="0" verdict="clean"></skillscan>';
  const row = '<f p="/r/data.json:1" rule="SCAN-INCOMPLETE:line-oversize" sev="critical"/>';
  const critical = clean.replace('findings="0" verdict="clean">', `findings="1" verdict="critical">${row}`);
  assert.deepEqual(parsePreparationReport(`<!-- before -->\n${clean}\n<!-- after -->`, 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(` \n<!-- first -->\n<!-- second -->\n${clean}\n<!-- after --> \n`, 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(` \t<!-- pre-fix -->${clean}  <!-- post-fix --> \n`, 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(`  ${clean}`, 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(clean.replace('files="2"', 'files="0"'), 0), { files: 0, rows: [] });
  assert.deepEqual(parsePreparationReport(clean.replace('files="2"', 'files = "12"'), 0), { files: 12, rows: [] });
  assert.deepEqual(parsePreparationReport(clean.replace('verdict="clean">', 'verdict="clean" >'), 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(clean.replace('files="2"', 'files="2" note="&amp;"'), 0), { files: 2, rows: [] });
  assert.deepEqual(parsePreparationReport(critical, 2), {
    files: 2,
    rows: [{ p: "/r/data.json:1", rule: "SCAN-INCOMPLETE:line-oversize", sev: "critical" }],
  });
  assert.deepEqual(parsePreparationReport(clean.replace('files="2"', 'files="2" skipped="0"'), 0), { files: 2, rows: [] });
  const invalid: [string, number][] = [
    ["", 0],
    ["</skillscan>", 0],
    [`<!--\u0001-->${clean}`, 0],
    [clean.replace("</skillscan>", ""), 0],
    [clean.replace("<skillscan ", "<other "), 0],
    [`text${clean}`, 0],
    [clean.replace("></skillscan>", "/></skillscan>"), 0],
    [clean.replace(' schema="ripwire.scan-skills/v1"', ""), 0],
    [clean.replace(' files="2"', ""), 0],
    [clean.replace('files="2"', 'files="2e0"'), 0],
    [clean.replace('files="2"', 'files="9007199254740992"'), 0],
    [clean.replace('files="2"', 'files="2" skipped="1"'), 0],
    [clean.replace('files="2"', 'files="2" files="2"'), 0],
    [clean.replace('verdict="clean"', 'verdict="warn"'), 0],
    [clean.replace('findings="0"', 'findings="1"'), 0],
    [clean.replace("></skillscan>", ">text</skillscan>"), 0],
    [`${clean} after`, 0],
    [clean, 3],
    [critical, 0],
    [critical.replace('verdict="critical"', 'verdict="warn"'), 2],
    [critical.replace('files="2"', 'files="2" capped="1"'), 2],
    [critical.replace('files="2"', 'files="2" shown="1"'), 2],
    [critical.replace("<f ", "<other "), 2],
    [critical.replace("/>", ">"), 2],
    [critical.replace("<f ", "text<f "), 2],
    [critical.replace('p="/r/data.json:1"', 'p=""'), 2],
    [critical.replace('rule="SCAN-INCOMPLETE:line-oversize"', 'rule=""'), 2],
    [critical.replace('sev="critical"', 'sev="warn"'), 2],
    [critical.replace("data.json", "data<.json"), 2],
    [critical.replace("data.json", "data&#X2e;json"), 2],
    [critical.replace("data.json", "data\u0001.json"), 2],
  ];
  for (const [report, code] of invalid) assert.equal(parsePreparationReport(report, code), undefined, report);
});

test("the pinned ripwire version equals the VERSION in scripts/ensure-ripwire.mjs", async () => {
  const script = await readFile(path.join(ROOT, "scripts", "ensure-ripwire.mjs"), "utf8");
  assert.equal(/^const VERSION = "([^"]+)";$/mu.exec(script)?.[1], PINNED_RIPWIRE);
});

test("the vendored ripwire is vendor/ripwire/ripwire in the package root, where the script and the bundles put it", () => {
  assert.equal(VENDORED_RIPWIRE, path.join(ROOT, "vendor", "ripwire", "ripwire"));
});

test("a vendored binary that is given by path runs, and the stand-in on PATH never does", async () => {
  const onPath = await standIn("from-path");
  const vendored = await stamp(await standIn("from-vendor"));
  const r = await withPath(path.dirname(onPath), () => runRipwire("/nonexistent", vendored));
  assert.equal(r.missing, false);
  assert.equal(r.refusal, undefined);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /from-vendor/u);
  assert.deepEqual(await calls(vendored), ["security --scan-skills=/nonexistent"]);
  assert.deepEqual(await calls(onPath), []);
});

test("a vendored binary with a missing or wrong VERSION stamp is refused, and it does not run", async () => {
  for (const [label, text] of [
    ["unstamped", null],
    ["0.4.0", "0.4.0"],
    ["0.4\\x1b[2J", "0.4\u001b[2J"],
  ] as const) {
    const vendored = await standIn("from-vendor");
    if (null !== text) await stamp(vendored, text);
    assert.deepEqual(
      await runRipwire("/nonexistent", vendored),
      {
        code: null,
        stdout: "",
        stderr: "",
        missing: false,
        refusal: `vendored ripwire at ${vendored} is ${label}, not the pinned ${PINNED_RIPWIRE}. The npm package fetches it with: node ${ENSURE}`,
      },
      label,
    );
    assert.deepEqual(await calls(vendored), [], label);
  }
});

test("a vendored binary that cannot start fails as ripwire failed, not as not found", async () => {
  const vendored = await stamp(await standIn("from-vendor"));
  await writeFile(vendored, "#!/nonexistent/interpreter\n");
  const home = await tmp("mg-home-");
  const empty = await tmp("mg-emptybin-");
  const prevHome = process.env["MARGRAVE_HOME"];
  process.env["MARGRAVE_HOME"] = home;
  try {
    const r = await withPath(empty, () => runRipwire("/nonexistent", vendored));
    assert.equal(r.missing, false);
    await assert.rejects(
      withPath(empty, () => scanWithRipwire(empty, opts([], { vendored }))),
      (err: unknown) => err instanceof MargraveError && err.message.includes("ripwire failed") && !err.message.includes("not found"),
    );
  } finally {
    if (prevHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = prevHome;
  }
});

test("ripwire is missing when the vendored path does not exist, and a ripwire on PATH does not stand in", async () => {
  const onPath = await stamp(await standIn("from-path"));
  const r = await withPath(path.dirname(onPath), () => runRipwire("/nonexistent", NO_VENDOR));
  assert.deepEqual(r, { code: "ENOENT", stdout: "", stderr: "", missing: true });
  assert.deepEqual(await calls(onPath), []);
});

test("with no path given and no stand-in on PATH, ripwire is missing", async () => {
  assert.deepEqual(await runRipwire("/nonexistent", NO_VENDOR), { code: "ENOENT", stdout: "", stderr: "", missing: true });
  const r = await withPath(await tmp("mg-emptybin-"), () => runRipwire("/nonexistent"));
  assert.deepEqual(r, { code: "ENOENT", stdout: "", stderr: "", missing: true });
});

test("a successful scan returns complete distinct output beyond the default buffer", async () => {
  const stdout = `scan:${"x".repeat(1024 * 1024 + 100)}`;
  const stderr = "scan warning";
  const bin = await scriptedRipwire({ stdout, stderr });
  const r = await withScripted(bin, () => runRipwire("/nonexistent"));
  assert.deepEqual(r, { code: 0, stdout, stderr, missing: false, version: PINNED_RIPWIRE });
});

test("an invalid scan path rejects with the spawn argument error", async () => {
  const bin = await scriptedRipwire({});
  await assert.rejects(runRipwire("/synthetic/\0path", path.join(bin, "ripwire")), { code: "ERR_INVALID_ARG_VALUE" });
});

test("parser reads single-quoted attributes and leaves a code point that does not exist as written", () => {
  const out = parseScanXml(xml("findings='1' verdict='warn'", `<f p='/r/a&#1114112;&#x110000;.md:1' rule='R' sev='warn'/>`), 1);
  assert.ok(out.ok);
  assert.equal(out.rows[0]?.p, "/r/a&#1114112;&#x110000;.md:1");
  assert.equal(out.rows[0]?.sev, "warn");
});

test("a ripwire killed by a signal has no exit code and refuses", async () => {
  const bin = await scriptedRipwire({ signal: true });
  const r = await withScripted(bin, () => runRipwire("/nonexistent"));
  assert.equal(r.code, null);
  assert.equal(r.missing, false);
  const dir = await scanDir({ "a/SKILL.md": "x\n" });
  await assert.rejects(
    withScripted(bin, () => scanWithRipwire(dir, opts([]))),
    /refused: ripwire failed \(exit null\)/u,
  );
});

test("a finding row without p or rule attributes parses with empty strings", () => {
  const out = parseScanXml(xml('findings="1" verdict="warn"', '<f sev="warn"/>'), 1);
  assert.ok(out.ok);
  assert.deepEqual(out.rows, [{ p: "", rule: "", sev: "warn" }]);
});

test("unscanned code is described from the root tag and the stderr tally", () => {
  const out = (attribute: string): string =>
    `<!-- code_not_flow_scanned="9" <x> -->\n<skillscan files="1" findings="0"${attribute} verdict="clean"></skillscan>`;
  const tally = (folders: string): string =>
    `ripwire scan: 0 finding(s) total (1 skill file(s) scanned, 0 unscannable file(s) skipped, ${folders} denylisted subtree(s) not descended)`;
  const scripts = (n: number | string): string => ` code_not_flow_scanned="${n}"`;
  const tail = ". Review them before you run them";
  for (const [stdout, stderr, expected, text] of [
    ["", "", 0, undefined],
    [out(""), tally("0"), 0, undefined],
    [out(scripts(0)), tally("1"), 1, undefined],
    [out(scripts(3)), tally("0"), 1, "did not check 3 script file(s) for network use"],
    [out(""), tally("2"), 1, "skipped 1 folder(s)"],
    [out(""), `cannot read "0 denylisted subtree(s) not descended"\n${tally("2")}`, 0, "skipped 2 folder(s)"],
    [out(scripts(3)), tally("2"), 0, "did not check 3 script file(s) for network use and skipped 2 folder(s)"],
    [
      out(scripts("x")),
      tally("-1"),
      1,
      "did not check an unknown number of script file(s) for network use and skipped an unknown number of folder(s)",
    ],
  ] as const)
    assert.equal(describeUnscanned(stdout, stderr, expected), text === undefined ? undefined : `ripwire ${text}${tail}`);
});
