import { mcpTestEnv } from "./mcp-test-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BODY_TOKEN_LIMIT, FIELD_WEIGHTS, NAME_BONUS, buildFieldTokens, queryTerms } from "../src/bm25.ts";
import { findSkillsWithCount } from "../src/skills.ts";
import { parseFindCategory } from "../src/search.ts";
import { insertSkills, temporaryCatalog } from "../src/catalog.ts";

import { CLI, fakeRipwire, newEntry, runCli, tmp, useHome, writeSkill } from "./helpers.ts";

test("ranking favors metadata coverage and source diversity", async (t) => {
  const home = await tmp("mg-ranking-");
  const previous = process.env["MARGRAVE_HOME"];
  process.env["MARGRAVE_HOME"] = home;
  const { db } = await temporaryCatalog();
  if (previous === undefined) delete process.env["MARGRAVE_HOME"];
  else process.env["MARGRAVE_HOME"] = previous;
  t.after(async () => {
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  const skills = [
    ["a-presets/one", "Audit design system", ["typography spacing color tokens"]],
    ["a-presets/two", "Audit design system", ["typography spacing color tokens"]],
    ["a-presets/three", "Audit design system", ["typography spacing color tokens"]],
    ["b-audit/design-system", `Audit design system typography spacing color tokens ${"guidance ".repeat(40)}`, []],
    ["c-audit/review", "Audit design system", ["typography spacing color tokens"]],
    ["d-specialist/concise", "Zephyr deployment", ["Zephyr deployment rollback recovery ".repeat(12)]],
    ["e-general/broad", `Zephyr deployment rollback recovery ${"generic guidance ".repeat(20)}`, []],
    ["f-strong/first", "Inspect nebula engines", ["Inspect nebula engines", "Inspect nebula engines"]],
    ["f-strong/second", "Inspect nebula engines", ["Inspect nebula engines from maintenance records"]],
    ["g-weak/third", `Inspect nebula engines ${"general guidance ".repeat(20)}`, []],
    ["h-equal/early", "Calibrate quantum sensors", ["Setup and prerequisites"]],
    ["i-equal/later", "Calibrate quantum sensors", ["Calibrate quantum sensors"]],
  ] as const;
  insertSkills(
    db,
    skills.map(([id, description, headings]) => {
      const [source = "", name = ""] = id.split("/");
      return {
        id,
        source,
        name,
        description,
        dir: name,
        revision: id,
        manifest: "{}",
        frontmatter: "{}",
        tokens: buildFieldTokens({ name, description, headings: [...headings], body: "" }),
      };
    }),
  );
  const query = "Audit design system typography spacing color tokens";
  const result = findSkillsWithCount(db, query, 5, true);
  assert.equal(result.hits[0]?.id, "b-audit/design-system");
  const preset = result.hits.find((hit) => "a-presets/one" === hit.id);
  assert.ok(preset && result.hits[0].score < preset.score);
  assert.ok(result.hits.slice(0, 3).some((hit) => "c-audit/review" === hit.id));
  assert.deepEqual(
    findSkillsWithCount(db, query, 2).hits.map((hit) => hit.id),
    result.hits.slice(0, 2).map((hit) => hit.id),
  );
  assert.equal(result.matchCount, 5);
  assert.ok(result.hits.every((hit) => !("source" in hit)));
  assert.ok(findSkillsWithCount(db, query, 5).hits.every((hit) => !("source" in hit) && !("matchedTerms" in hit)));

  const [specialist, generic] = findSkillsWithCount(db, "Zephyr deployment rollback recovery", 5, true).hits;
  assert.equal(specialist?.id, "d-specialist/concise");
  assert.ok(specialist.matchedTerms && generic?.matchedTerms);
  assert.ok(specialist.score > generic.score);
  assert.ok(
    new Set([...specialist.matchedTerms.name, ...specialist.matchedTerms.description]).size <
      new Set([...generic.matchedTerms.name, ...generic.matchedTerms.description]).size,
  );

  const strong = findSkillsWithCount(db, "Inspect nebula engines", 3, true).hits;
  assert.deepEqual(
    strong.slice(0, 2).map((hit) => hit.id),
    ["f-strong/first", "f-strong/second"],
  );
  assert.equal(strong[2]?.id, "g-weak/third");

  const equal = findSkillsWithCount(db, "Calibrate quantum sensors", 2, true).hits;
  assert.deepEqual(
    equal.map((hit) => hit.id),
    ["i-equal/later", "h-equal/early"],
  );
  assert.ok(equal[0]!.score > equal[1]!.score);
  assert.deepEqual(equal[0]!.matchedTerms!.description, equal[1]!.matchedTerms!.description);

  const exact = {
    id: "exact/known",
    source: "exact",
    name: query,
    description: "Audit checklist",
    dir: "known",
    revision: "revision",
    manifest: "{}",
    frontmatter: "{}",
  };
  insertSkills(db, [{ ...exact, tokens: buildFieldTokens({ ...exact, headings: [], body: "" }) }]);
  const withExact = findSkillsWithCount(db, query, 3, true);
  assert.equal(withExact.exact, true);
  assert.deepEqual(
    withExact.hits.slice(0, 2).map((hit) => hit.id),
    [exact.id, "b-audit/design-system"],
  );

  const original = newEntry("a", "audit-layout", "Audit layout for contrast");
  const copy = { ...original, source: "b", id: "b/audit-layout" };
  const keyboard = { ...newEntry("a", "layout-audit", "Audit layout for keyboard"), revision: "keyboard" };
  insertSkills(db, [original, copy, keyboard]);
  const withCopy = findSkillsWithCount(db, "audit layout", 3, true, new Set(["a", "b"]));
  assert.deepEqual(
    withCopy.hits.map((hit) => hit.id),
    [original.id, keyboard.id, copy.id],
  );
});

test("ranking limits exact matches and diversifies after an exact result", async (t) => {
  const home = await tmp("mg-ranking-exact-");
  useHome(t, home);
  const { db } = await temporaryCatalog();
  t.after(async () => {
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  const exact = { ...newEntry("a", "lumen layout", "Lumen layout exact"), revision: "exact" };
  const sameSource = { ...newEntry("a", "related", "Lumen layout guidance"), revision: "same-source" };
  const otherSource = { ...newEntry("z", "related", "Lumen layout guidance"), revision: "other-source" };
  insertSkills(db, [exact, sameSource, otherSource]);
  assert.deepEqual(
    findSkillsWithCount(db, "lumen layout", 3, true).hits.map((hit) => hit.id),
    [exact.id, otherSource.id, sameSource.id],
  );
  const anotherExact = { ...newEntry("b", "lumen layout", "Lumen layout exact"), revision: "another-exact" };
  insertSkills(db, [anotherExact]);
  assert.equal(findSkillsWithCount(db, "lumen layout", 1, true).hits.length, 1);

  const revisionExact = { ...newEntry("b", "quantum panel", "Quantum panel exact"), revision: "shared-revision" };
  const sameRevision = { ...newEntry("a", "related-quantum", "Quantum panel guidance"), revision: "shared-revision" };
  const otherRevision = { ...newEntry("z", "related-quantum", "Quantum panel guidance"), revision: "other-revision" };
  insertSkills(db, [revisionExact, sameRevision, otherRevision]);
  assert.deepEqual(
    findSkillsWithCount(db, "quantum panel", 3, true).hits.map((hit) => hit.id),
    [revisionExact.id, otherRevision.id, sameRevision.id],
  );
});

test("frozen search benchmark", async (t) => {
  const home = await tmp("mg-benchmark-");
  const previous = process.env["MARGRAVE_HOME"];
  process.env["MARGRAVE_HOME"] = home;
  const { db } = await temporaryCatalog();
  if (previous === undefined) delete process.env["MARGRAVE_HOME"];
  else process.env["MARGRAVE_HOME"] = previous;
  t.after(async () => {
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  const skills = [
    ["benchmark-core/api-contracts", "Review API contracts and endpoint idempotency in a deployment workflow."],
    ["benchmark-core/terraform-modules", "Plan reusable Terraform modules for infrastructure in a deployment workflow."],
    ["benchmark-extra/terraform-aws", "Configure the AWS provider for Terraform."],
    [
      "benchmark-core/incident-review",
      "Review incident escalation and write an incident summary.",
      "PagerDuty notifications appear in this example.",
    ],
    ["benchmark-core/latvian-proofreader", "Labojiet pieturzīmes, komatus un pareizrakstību."],
    ["benchmark-core/hindi-editor", "हिन्दी वाक्य संपादन और व्याकरण।"],
    ["benchmark-extra/japanese-catalog", "資料 目録 の 編集。"],
    ["benchmark-core/release-notes", "Write public release summaries."],
    ["benchmark-extra/release-notes", "Write internal release summaries."],
  ] as const;
  insertSkills(
    db,
    skills.map(([id, description, body]) => {
      const [source = "", name = ""] = id.split("/");
      return {
        id,
        source,
        name,
        description,
        dir: name,
        revision: "revision",
        manifest: "{}",
        frontmatter: "{}",
        tokens: buildFieldTokens({ name, description, headings: [], body: body ?? "Use this guide." }),
      };
    }),
  );
  const cases: [string, string[]][] = [
    ["benchmark-core/api-contracts", ["benchmark-core/api-contracts"]],
    ["Terraform modules", ["benchmark-core/terraform-modules"]],
    ["Please compare reusable Terraform modules for an infrastructure plan", ["benchmark-core/terraform-modules"]],
    ["incident review escalation", ["benchmark-core/incident-review"]],
    ["release-notes", ["benchmark-core/release-notes", "benchmark-extra/release-notes"]],
    ["benchmark-extra/release-notes", ["benchmark-extra/release-notes"]],
    ["idempotency", ["benchmark-core/api-contracts"]],
    ["pieturzīmes", ["benchmark-core/latvian-proofreader"]],
    ["हिन्दी", ["benchmark-core/hindi-editor"]],
    ["資料", ["benchmark-extra/japanese-catalog"]],
    ["workflow", []],
    ["quasar", []],
    ["pagerduty", []],
    ["workflow quasar", []],
  ];
  let top = 0,
    recall = 0,
    falseRecommendations = 0;
  for (const [query, expected] of cases) {
    const ids = findSkillsWithCount(db, query, 5).hits.map((hit) => hit.id);
    if (0 === expected.length) falseRecommendations += Number(0 < ids.length);
    else {
      top += Number(expected.includes(ids[0] ?? ""));
      recall += expected.filter((id) => ids.includes(id)).length;
      for (const id of expected) assert.ok(ids.includes(id), `${query}: missing ${id}`);
    }
    if (["idempotency", "pieturzīmes", "हिन्दी", "資料", "benchmark-extra/release-notes"].includes(query)) {
      assert.equal(ids[0], expected[0], query);
    }
    console.log(`benchmark ${query}: ${ids.join(", ") || "abstain"}`);
  }
  console.log(`benchmark top-1 ${top}/10, recall@5 ${recall}/11, false recommendations ${falseRecommendations}/4`);
  // Baseline at 4fa4c0f: top-1 6/10, recall@5 7/11, false recommendations 0/4.
  assert.ok(6 <= top);
  assert.ok(7 <= recall);
  assert.ok(0 >= falseRecommendations);
  assert.equal(top, 10);
  assert.equal(recall, 11);
  assert.deepEqual(findSkillsWithCount(db, "summaries", 5).hits, []);
  assert.equal(findSkillsWithCount(db, "summaries", 5, false, new Set(["benchmark-extra"])).hits[0]?.id, "benchmark-extra/release-notes");
  db.exec("CREATE VIRTUAL TABLE temp.benchmark_vocab USING fts5vocab(main, fts, instance)");
  for (const term of ["pieturzīmes", "हिन्दी", "資料"]) {
    assert.equal(queryTerms(term).terms[0], term);
    assert.ok(db.prepare("SELECT term FROM temp.benchmark_vocab WHERE term = ?").get(term));
  }
});

test("relevance benchmark for competing stem matches", async (t) => {
  const home = await tmp("mg-relevance-baseline-");
  useHome(t, home);
  const { db } = await temporaryCatalog();
  t.after(async () => {
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  insertSkills(db, [
    newEntry("github", "comment-edit", "Edit an existing GitHub comment"),
    newEntry("github", "comment-post", "Post a new GitHub comment"),
    newEntry("writing", "word-polish", "Polish wording and improve prose"),
    newEntry("documents", "word-edit", "Edit a Word document"),
    newEntry("database", "performance", "Tune database performance and queries"),
    newEntry("music", "performer", "A musician performs at concerts"),
    newEntry("archive", "runtime", "Performs database backup and query recovery for SQLite."),
    newEntry("database", "tuning", "Measure SQLite query performance and optimize database indexes."),
    newEntry("language", "latvian", "Labojiet pieturzīmes un pareizrakstību"),
  ]);
  for (const [query, expected] of [
    ["edit GitHub comment", "github/comment-edit"],
    ["post GitHub comment", "github/comment-post"],
    ["polish wording", "writing/word-polish"],
    ["edit Word document", "documents/word-edit"],
    ["tune database performance", "database/performance"],
    ["SQLite database performance", "database/tuning"],
    ["SQLite database performs", "archive/runtime"],
    ["SQLite backup recovery", "archive/runtime"],
    ["performance", "database/performance"],
    ["performs", "music/performer"],
    ["editing existing GitHub comments", "github/comment-edit"],
    ["database/performances", "database/performance"],
    ["pieturzīmes", "language/latvian"],
    ["github/comment-edit", "github/comment-edit"],
    ["comment-post", "github/comment-post"],
    ["configure FTS5 tokenizers", undefined],
    ["renew a passport on Mars", undefined],
  ] as const) {
    assert.equal(findSkillsWithCount(db, query, 5).hits[0]?.id, expected, query);
  }
  const performance = findSkillsWithCount(db, "SQLite database performance", 25, true);
  const performs = findSkillsWithCount(db, "SQLite database performs", 25, true);
  assert.equal(performance.hits[0]?.id, "database/tuning");
  assert.equal(performs.hits[0]?.id, "archive/runtime");
  assert.equal(performance.matchCount, 3);
  // Only order changes. Each skill keeps its score, recommendation and matched terms.
  for (const result of [performance, performs]) result.hits.sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(performance, performs);
});

test("ordinary search preserves explained recommendations across evidence and filters", async (t) => {
  const home = await tmp("mg-filter-regression-");
  useHome(t, home);
  const { db } = await temporaryCatalog();
  t.after(async () => {
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  const heading = newEntry("a", "react-heading", "Guide to operations");
  heading.tokens = buildFieldTokens({ ...heading, headings: ["React nebula calibration"], body: "" });
  const tokenless = newEntry("b", "of", "Guide to operations");
  tokenless.tokens = buildFieldTokens({ ...tokenless, headings: ["React"], body: "" });
  insertSkills(db, [
    newEntry("a", "react-name", "Nebula calibration guide"),
    heading,
    newEntry("a", "react-body-complete", "Guide to operations", "nebula calibration"),
    newEntry("a", "react-body-partial", "Guide to operations", "nebula"),
    newEntry("b", "react-description", "Unique zirconium guide"),
    newEntry("a", "react-obsidian", "Guide to operations"),
    newEntry("b", "react-other", "Obsidian guide"),
    newEntry("a", "react-one", "Krypton guide"),
    newEntry("b", "react-two", "Krypton guide"),
    newEntry("b", "vue-name", "Nebula calibration guide"),
    newEntry("special", "the", "Guide to operations"),
    tokenless,
  ]);
  const react = parseFindCategory("react");
  assert.ok(react);
  // The classifier hides weak hits too. Check which candidates actually left SQLite.
  const partialId = db.prepare("SELECT rowid FROM skills WHERE id = ?").get("a/react-body-partial")?.["rowid"];
  assert.ok(partialId);
  const reads = t.mock.method(StatementSync.prototype, "all");
  for (const [explain, scope, category] of [
    [false, undefined, null],
    [true, undefined, null],
    [false, new Set(["a"]), null],
    [false, undefined, react],
    [true, new Set(["a"]), react],
  ] as const) {
    findSkillsWithCount(db, "nebula calibration", 25, explain, scope, category);
    const rows = reads.mock.calls.at(-1)?.result;
    assert.ok(rows);
    assert.ok(rows.some((row) => "a/react-body-complete" === row["id"]));
    assert.equal(
      rows.some((row) => "a/react-body-partial" === row["id"]),
      explain,
    );
    assert.equal(
      rows.some((row) => partialId === row["rowid"] && "body" === row["col"]),
      explain,
    );
  }
  reads.mock.restore();
  for (const query of [
    "nebula calibration",
    "nebula calibration quasar",
    "zirconium",
    "obsidian",
    "krypton",
    "of",
    "special/the",
    "a/react-name",
    "missing quasar",
  ]) {
    for (const scope of [undefined, new Set(["a"]), new Set(["b"]), new Set<string>()]) {
      for (const category of [null, react]) {
        for (const limit of [1, 25]) {
          const ordinary = findSkillsWithCount(db, query, limit, false, scope, category);
          const explained = findSkillsWithCount(db, query, 25, true, scope, category);
          assert.equal(ordinary.matchCount, explained.matchCount, query);
          assert.equal(ordinary.exact, explained.exact, query);
          assert.deepEqual(
            ordinary.hits,
            explained.hits
              .filter((hit) => hit.recommended)
              .slice(0, limit)
              .map(({ id, name, description, revision, score }) => ({ id, name, description, revision, score })),
            query,
          );
        }
      }
    }
  }
  const body = findSkillsWithCount(db, "nebula calibration", 25, true);
  assert.equal(body.hits.find((hit) => "a/react-body-complete" === hit.id)?.recommended, true);
  assert.equal(body.hits.find((hit) => "a/react-body-partial" === hit.id)?.recommended, false);
  const partial = findSkillsWithCount(db, "nebula calibration quasar", 25, true);
  assert.equal(partial.hits.find((hit) => "a/react-heading" === hit.id)?.recommended, true);
  assert.equal(partial.hits.find((hit) => "a/react-body-complete" === hit.id)?.recommended, false);
  assert.equal(findSkillsWithCount(db, "zirconium", 25).hits[0]?.id, "b/react-description");
  assert.deepEqual(
    findSkillsWithCount(db, "obsidian", 25).hits.map((hit) => hit.id),
    ["a/react-obsidian"],
  );
  assert.deepEqual(findSkillsWithCount(db, "krypton", 25).hits, []);
  assert.equal(findSkillsWithCount(db, "of", 25, false, new Set(["a"]), react).exact, false);
  assert.equal(findSkillsWithCount(db, "of", 25, false, new Set(["b"]), react).exact, true);
  assert.equal(findSkillsWithCount(db, "a/react-name", 25, false, new Set(["b"]), react).exact, false);
});

test("search relevance and CLI/MCP parity on an installed corpus", async (t) => {
  const dir = await tmp("mg-find-source-");
  const home = await tmp("mg-find-home-");
  const fakeBin = await fakeRipwire();
  let db: DatabaseSync | undefined;
  t.after(async () => {
    db?.close();
    await Promise.all([dir, home, fakeBin].map((p) => rm(p, { recursive: true, force: true })));
  });
  const longPrefix = `${"x".repeat(1022)}😀`;
  const skills = [
    ["a-long-note", `${longPrefix} quasars spectrometer`, ""],
    ["z-long-note", `${longPrefix} quasar spectrometer`, ""],
    ["limit-note", `${longPrefix}y`, ""],
    [
      "react-perf",
      "Profile React rendering performance and optimize components",
      "# React rendering\nUse the profiler to inspect slow renders.",
    ],
    ["vue-perf", "Profile Vue rendering performance and optimize components", "# Vue rendering\nInspect slow components."],
    ["react-tests", "Test React forms and validation", "# Form testing\nTest interactive React form validation."],
    ["go-tests", "Write test cases in Go", "# Go testing\nRun Go unit tests."],
    ["rust-tests", "Write test cases in Rust", "# Rust testing\nRun Rust unit tests."],
    ["postgres-indexes", "Tune PostgreSQL database indexes and query performance", "# Index maintenance\nAnalyze database queries."],
    ["postgres-migrations", "Plan PostgreSQL database schema migrations", "# Schema migration\nDeploy database changes."],
    ["mysql-indexes", "Tune MySQL database indexes and query performance", "# Index maintenance\nAnalyze MySQL queries."],
    ["github-ci", "Repair GitHub Actions CI cache", "# Workflow cache\nRefresh stale caches."],
    ["gitlab-ci", "Repair GitLab CI cache", "# Pipeline cache\nRefresh stale caches."],
    ["python-packaging", "Package Python libraries for distribution", "# Publishing wheels\nBuild Python packages."],
    ["docker-compose", "Run local services with Docker Compose", "# Containers\nStart dependent services."],
    ["heading-evidence", "A guide to application operations", `${"filler ".repeat(BODY_TOKEN_LIMIT)}\n# Kubernetes pod eviction`],
    [
      "body-evidence",
      "A guide to application diagnostics",
      "# Troubleshooting\nInvestigate elusive semaphore contention. Docker Docker Docker.",
    ],
    ["markdown-samples", "Show nested Markdown code examples", "````markdown\n```sh\n# YAML anchors\n```\n````"],
    [
      "config-reuse",
      "Share settings across a group of services",
      "# YAML anchors\nReuse configuration across jobs. Define a block once and refer to it in other sections. Share the defaults while overriding deployment, environment, and runtime settings.",
    ],
  ] as const;
  for (const [name, description, body] of skills) await writeSkill(dir, name, description, body);
  const install = await runCli(["install", dir], { home, fakeBin });
  assert.equal(install.code, 0, install.stderr);
  const source = /^installed (\S+)/mu.exec(install.stdout)?.[1];
  assert.ok(source);
  const index = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  db = index;
  const heldOut = [
    ["How can I profile React performance?", "react-perf"],
    ["Control deployment with YAML anchors", "config-reuse"],
    ["Investigate elusive semaphore contention", "body-evidence"],
    ["Run Go unit tests", "go-tests"],
    ["How do I buy a concert ticket with Docker?", null],
    ["How do I renew a license on GitHub?", null],
    ["What is the rainfall tolerance for containers?", null],
    ["Explain profilers on Mars", null],
  ] as const;
  await t.test("held-out recommendation rule", () => {
    let recall = 0;
    let falseRecommendations = 0;
    let baselineRecall = 0;
    let baselineFalseRecommendations = 0;
    const baseline = index.prepare(`WITH hits AS MATERIALIZED (
      SELECT rowid, -bm25(fts, ${FIELD_WEIGHTS.name}, ${FIELD_WEIGHTS.description}, ${FIELD_WEIGHTS.headings}, ${FIELD_WEIGHTS.body}) AS s
      FROM fts WHERE fts MATCH ?
    ), cand AS (
      SELECT rowid, s FROM hits
      UNION ALL SELECT rowid, 0 FROM skills WHERE (name_lc = ? OR id_lc = ?) AND rowid NOT IN (SELECT rowid FROM hits)
    ) SELECT k.id, (k.name_lc = ? OR k.id_lc = ?) AS exact,
      c.s + CASE WHEN k.name_lc = ? OR k.id_lc = ? THEN ${NAME_BONUS} ELSE 0 END AS score
      FROM cand c JOIN skills k ON k.rowid = c.rowid ORDER BY exact DESC, score DESC, k.id LIMIT 3`);
    for (const [query, expected] of heldOut) {
      const hits = findSkillsWithCount(index, query, 3).hits;
      const q = query.trim().toLowerCase();
      const oldHits = baseline.all(
        queryTerms(query)
          .terms.map((term) => `"${term}"`)
          .join(" OR "),
        q,
        q,
        q,
        q,
        q,
        q,
      ) as unknown as { id: string }[];
      if (null === expected) {
        falseRecommendations += Number(0 < hits.length);
        baselineFalseRecommendations += Number(0 < oldHits.length);
      } else {
        recall += Number(hits.some((hit) => hit.id === `${source}/${expected}`));
        baselineRecall += Number(oldHits.some((hit) => hit.id === `${source}/${expected}`));
      }
    }
    assert.equal(recall, 4);
    assert.equal(falseRecommendations, 0);
    assert.equal(baselineRecall, 4);
    assert.equal(baselineFalseRecommendations, 4);
    console.log(`held-out baseline: recall ${baselineRecall}/4, false recommendations ${baselineFalseRecommendations}/4`);
    console.log(`held-out new: recall ${recall}/4, false recommendations ${falseRecommendations}/4`);
  });
  await t.test("incidental body overlap is weak and has distinct evidence", async () => {
    const query = "How do I repair a toaster with Docker?";
    const baseline = index
      .prepare("SELECT skills.id FROM fts JOIN skills ON skills.rowid = fts.rowid WHERE fts MATCH ? ORDER BY bm25(fts)")
      .all('"repair" OR "toaster" OR "docker"') as unknown as { id: string }[];
    assert.ok(baseline.some((hit) => hit.id === `${source}/body-evidence`));
    assert.deepEqual(findSkillsWithCount(index, query, undefined).hits, []);
    const hits = findSkillsWithCount(index, query, 25, true).hits;
    const weak = hits.find((hit) => hit.id === `${source}/body-evidence`);
    assert.equal(weak?.recommended, false);
    assert.deepEqual(weak?.matchedTerms?.body, ["docker"]);
    const cli = await runCli(["find", "--category", "general", query, "--explain"], { home, fakeBin });
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /weak match/u);
    assert.match(cli.stdout, /matches in body \(docker\)/u);
    assert.doesNotMatch(cli.stdout, /load:/u);
    const json = await runCli(["find", "--category", "general", query, "--explain", "--json"], { home, fakeBin });
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(
      (JSON.parse(json.stdout) as { results: typeof hits }).results,
      hits.map((hit) => ({ ...hit, source, commit: null, license: null, scanVerdict: "unknown", scanOverridden: null })),
    );
  });
  await t.test("recommendations precede weak matches before the limit", () => {
    const hits = findSkillsWithCount(index, "Investigate elusive semaphore contention Docker", 1, true).hits;
    assert.equal(hits[0]?.id, `${source}/body-evidence`);
    assert.equal(hits[0]?.recommended, true);
    assert.deepEqual(hits[0]?.matchedTerms?.body, ["content", "docker", "elus", "investig", "semaphor"]);
  });
  const cases: [string, string, string | null, "first" | "top-three" | "ci" | "empty"][] = [
    ["React render profiling", "How do I profile rendering performance in React?", "react-perf", "first"],
    ["React form validation", "How do I test a React form with validation?", "react-tests", "first"],
    ["Go test cases", "How should I write test cases in Go?", "go-tests", "first"],
    ["PostgreSQL index tuning", "Tune PostgreSQL indexes after a database schema migration", "postgres-indexes", "top-three"],
    ["GitHub stale cache", "My GitHub Actions CI cache is stale", "github-ci", "first"],
    ["Vue performance", "Profile Vue rendering performance", "vue-perf", "first"],
    ["Rust testing", "Write test cases in Rust", "rust-tests", "first"],
    ["MySQL indexes", "Tune MySQL indexes", "mysql-indexes", "first"],
    ["PostgreSQL migrations", "PostgreSQL schema migrations", "postgres-migrations", "first"],
    ["GitLab pipeline", "GitLab CI cache", "gitlab-ci", "first"],
    ["case and punctuation", "REACT: rendering PERFORMANCE!", "react-perf", "first"],
    ["inflected forms", "testing validated React forms", "react-tests", "first"],
    ["short Go term", "Go", "go-tests", "first"],
    ["short CI term", "CI", null, "ci"],
    ["qualified ID", `${source}/vue-perf`, "vue-perf", "first"],
    ["heading evidence", "Kubernetes pod eviction", "heading-evidence", "first"],
    ["body evidence", "semaphore contention", "body-evidence", "first"],
    ["Python packaging", "Publish Python wheels", "python-packaging", "first"],
    ["Docker services", "Docker Compose local services", "docker-compose", "first"],
    ["unrelated text", "quasar xylophone nebula", null, "empty"],
    ["unmatched TLS request", "How do I renew a TLS certificate?", null, "empty"],
  ];
  for (const [name, query, expected, kind] of cases) {
    await t.test(name, () => {
      const ids = findSkillsWithCount(index, query, undefined).hits.map((hit) => hit.id);
      if ("empty" === kind) assert.deepEqual(ids, []);
      else if ("first" === kind) assert.equal(ids[0], `${source}/${expected}`);
      else if ("top-three" === kind) assert.ok(ids.slice(0, 3).includes(`${source}/${expected}`), ids.join(", "));
      else for (const skill of ["github-ci", "gitlab-ci"]) assert.ok(ids.includes(`${source}/${skill}`), ids.join(", "));
    });
  }
  await t.test("YAML anchors rank the real heading while retaining the example", () => {
    const ids = findSkillsWithCount(index, "YAML anchors", 50).hits.map((hit) => hit.id);
    assert.ok(ids.includes(`${source}/markdown-samples`));
    assert.equal(ids[0], `${source}/config-reuse`);
  });
  await t.test("description excerpts preserve ranking and the exact boundary", () => {
    const { hits } = findSkillsWithCount(index, "quasar spectrometer", 2, true);
    assert.deepEqual(
      hits.map((hit) => hit.id),
      [`${source}/z-long-note`, `${source}/a-long-note`],
    );
    assert.ok(hits.every((hit) => hit.description === `${longPrefix}…`));
    const exact = findSkillsWithCount(index, `${source}/limit-note`, 1).hits[0];
    assert.equal(exact?.description, `${longPrefix}y`);
  });
  await t.test("CLI and stdio MCP agree on limited ordered results and hint", async () => {
    const query = "profile rendering performance";
    const cli = await runCli(["find", "--category", "general", query, "--limit", "2", "--json"], { home, fakeBin });
    assert.equal(cli.code, 0, cli.stderr);
    for (const hit of (JSON.parse(cli.stdout) as { results: { revision: string }[] }).results) {
      assert.match(hit.revision, /^sha256:[0-9a-f]{64}$/u);
    }
    const ids = (JSON.parse(cli.stdout) as { results: { id: string }[] }).results.map((hit) => hit.id);
    assert.equal(ids.length, 2);
    const client = new Client({ name: "find-test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp"],
      env: mcpTestEnv({ PATH: process.env["PATH"] ?? "", MARGRAVE_HOME: home }),
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "find_skills", arguments: { category: "general", task: query, limit: 2 } });
      assert.notEqual(result.isError, true);
      const text = (result.content as { text: string }[]).map((item) => item.text).join("\n");
      assert.deepEqual(
        [...text.matchAll(/^\d+\. (\S+)/gmu)].map((match) => match[1]),
        ids,
      );
      assert.doesNotMatch(text, /load:/u);
      assert.match(text, /Compare the descriptions if several skills qualify/u);
      const focused = await runCli(["find", query, "--category", "react", "--json"], { home, fakeBin });
      assert.equal(focused.code, 0, focused.stderr);
      const reactId = `${source}/react-perf`;
      assert.deepEqual(
        (JSON.parse(focused.stdout) as { results: { id: string }[] }).results.map((hit) => hit.id),
        [reactId],
      );
      const focusedMcp = await client.callTool({ name: "find_skills", arguments: { task: query, category: "react" } });
      assert.notEqual(focusedMcp.isError, true);
      assert.deepEqual(
        (focusedMcp.structuredContent as { results: { id: string }[] }).results.map((hit) => hit.id),
        [reactId],
      );
      const general = await runCli(["find", query, "--category", " GeNeRaL ", "--limit", "2", "--json"], { home, fakeBin });
      assert.deepEqual(general, cli);
      const generalMcp = await client.callTool({ name: "find_skills", arguments: { task: query, category: " GeNeRaL ", limit: 2 } });
      assert.deepEqual(generalMcp.structuredContent, result.structuredContent);
      const plain = await runCli(["find", "--category", "general", query, "--limit", "2"], { home, fakeBin });
      assert.equal(plain.code, 0, plain.stderr);
      assert.doesNotMatch(plain.stdout, /load:/u);
      assert.match(plain.stdout, /Compare the descriptions if several skills qualify/u);
      const weakQuery = "How do I repair a toaster with Docker?";
      const weak = await client.callTool({ name: "find_skills", arguments: { category: "general", task: weakQuery, explain: true } });
      const weakText = (weak.content as { text: string }[]).map((item) => item.text).join("\n");
      const cliWeak = await runCli(["find", "--category", "general", weakQuery, "--explain"], { home, fakeBin });
      assert.equal(weakText, cliWeak.stdout.trimEnd());
      assert.match(weakText, /weak match/u);
      assert.doesNotMatch(weakText, /load:/u);

      const task = "quasar spectrometer";
      const longArgs = ["find", "--category", "general", task, "--limit", "2"];
      const longCli = await runCli(longArgs, { home, fakeBin });
      assert.equal(longCli.code, 0, longCli.stderr);
      assert.ok(longCli.stdout.includes(`\n   ${longPrefix}…\n`));
      const longJson = await runCli([...longArgs, "--json"], { home, fakeBin });
      assert.equal(longJson.code, 0, longJson.stderr);
      const longMcp = await client.callTool({ name: "find_skills", arguments: { category: "general", task, limit: 2 } });
      assert.notEqual(longMcp.isError, true);
      const longText = (longMcp.content as { text: string }[]).map((item) => item.text).join("\n");
      assert.equal(longText, longCli.stdout.trimEnd());
      assert.deepEqual((longMcp.structuredContent as { results?: unknown } | undefined)?.results, JSON.parse(longJson.stdout).results);
      const loaded = await runCli(["load", `${source}/z-long-note`, "--json"], { home, fakeBin });
      assert.equal(loaded.code, 0, loaded.stderr);
      assert.ok((JSON.parse(loaded.stdout) as { frontmatter: string }).frontmatter.includes(`${longPrefix} quasar`));
    } finally {
      await client.close();
    }
  });
});
