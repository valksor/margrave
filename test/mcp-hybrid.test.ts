import { mcpTestEnv } from "./mcp-test-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { handleHostedMcp } from "../src/hosted.ts";
import { scanSource } from "../src/scan.ts";
import { toEntries } from "../src/source-files.ts";
import { CLI, runCli, seedIndex, tmp, useHome, writeSkill } from "./helpers.ts";

function serveHosted(req: IncomingMessage, res: ServerResponse): void {
  const method = req.method!;
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: new Headers(req.headers as Record<string, string>),
    ...("POST" === method ? { body: Readable.toWeb(req), duplex: "half" } : {}),
  };
  void handleHostedMcp(new Request("http://localhost/mcp", init), { skillsSh: false })
    .then(async (response) => {
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    })
    .catch(() => res.writeHead(500).end());
}

test("the MCP command rejects a bearer token over HTTP before starting", async () => {
  const result = await runCli(["mcp", "--hosted-url", "http://127.0.0.1/mcp"], {
    home: await tmp("mg-hybrid-invalid-"),
    extra: { MARGRAVE_HOSTED_TOKEN: "test-token" },
  });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /Invalid hosted endpoint or token settings/u);
  assert.doesNotMatch(result.stderr, /test-token|127\.0\.0\.1/u);
  assert.equal(result.stdout, "");
});

test("hybrid MCP keeps overlapping local and hosted skill IDs in their own catalogs", { timeout: 60_000 }, async (t) => {
  const dir = await tmp("mg-hybrid-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const localHome = path.join(dir, "local", "store");
  const hostedHome = path.join(dir, "hosted", "store");
  useHome(t, localHome);
  for (const [catalog, home] of [
    ["local", localHome],
    ["hosted", hostedHome],
  ] as const) {
    const source = path.join(dir, catalog, "shared");
    const skill = await writeSkill(source, "overlap", "Shared skill", `# Overlap\n\n${catalog} skill body\n`);
    await writeFile(path.join(skill, "reference.md"), `${catalog} reference\n`);
    const scan = await scanSource(source, true);
    assert.equal(scan.skills.length, 1);
    await mkdir(home);
    process.env["MARGRAVE_HOME"] = home;
    await seedIndex(
      toEntries("shared", scan.skills, (folder) => folder),
      [{ id: "shared", kind: "local", spec: source, path: source, subpath: "", ref: null, commit: null, installedAt: "now" }],
    );
  }

  let upstreamRequests = 0;
  let stall: (() => void) | undefined;
  const server = createServer((req, res) => {
    upstreamRequests++;
    if ("POST" === req.method && stall !== undefined) {
      stall();
      req.resume();
      return;
    }
    serveHosted(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && "object" === typeof address);

  const client = new Client({ name: "hybrid-test", version: "1" });
  t.after(async () => {
    await client.close();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp", "--hosted-url", `http://127.0.0.1:${address.port}/mcp`],
      env: mcpTestEnv({ PATH: process.env["PATH"] ?? "", MARGRAVE_HOME: localHome }),
    }),
    { signal: t.signal },
  );
  const { tools } = await client.listTools(undefined, { signal: t.signal });
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "find_skills",
    "hosted_find_skills",
    "hosted_load_skill",
    "hosted_read_skill_file",
    "load_skill",
    "read_skill_file",
  ]);
  const revisions: string[] = [];
  for (const [catalog, prefix] of [
    ["local", ""],
    ["hosted", "hosted_"],
  ] as const) {
    const find = `${prefix}find_skills`;
    const load = `${prefix}load_skill`;
    const read = `${prefix}read_skill_file`;
    assert.match(tools.find(({ name }) => name === find)?.description ?? "", new RegExp(`\\b${load}\\b`, "u"));
    assert.match(tools.find(({ name }) => name === load)?.description ?? "", new RegExp(`\\b${read}\\b`, "u"));
    const found = await client.callTool({ name: find, arguments: { task: "overlap", category: "general" } }, { signal: t.signal });
    assert.notEqual(found.isError, true);
    const data = found.structuredContent;
    assert.ok("object" === typeof data && null !== data && "results" in data);
    const hits = data.results;
    assert.ok(Array.isArray(hits));
    const [hit] = hits as { id: string; revision: string }[];
    assert.ok(hit);
    assert.equal(hit.id, "shared/overlap");
    assert.match(hit.revision, /^sha256:[0-9a-f]{64}$/u);
    revisions.push(hit.revision);
    if ("hosted" === catalog) {
      assert.equal(found.content[0]?.type, "text");
      assert.match(found.content[0].text, /hosted_load_skill/u);
    }

    const selected = { id: hit.id, revision: hit.revision };
    const loaded = await client.callTool({ name: load, arguments: selected }, { signal: t.signal });
    assert.notEqual(loaded.isError, true);
    assert.ok(loaded.content.some((item) => "text" === item.type && item.text.includes(`${catalog} skill body`)));
    const supportingFile = await client.callTool({ name: read, arguments: { ...selected, path: "reference.md" } }, { signal: t.signal });
    assert.notEqual(supportingFile.isError, true);
    assert.ok(supportingFile.content.some((item) => "text" === item.type && `${catalog} reference\n` === item.text));
    if ("local" === catalog) assert.equal(upstreamRequests, 0);
  }
  assert.notEqual(revisions[0], revisions[1]);
  assert.ok(0 < upstreamRequests);

  const search = { task: "overlap", category: "general" };
  const accepted = new Promise<void>((resolve) => {
    stall = resolve;
  });
  let hostedFinished = false;
  const waiting = client.callTool({ name: "hosted_find_skills", arguments: search }, { signal: t.signal }).finally(() => {
    hostedFinished = true;
  });
  await Promise.race([accepted, waiting]);
  const local = await client.callTool({ name: "find_skills", arguments: search }, { signal: t.signal });
  assert.notEqual(local.isError, true);
  assert.equal(hostedFinished, false);
  assert.equal((await waiting).isError, true);
  stall = undefined;
  const recovered = await client.callTool({ name: "hosted_find_skills", arguments: search }, { signal: t.signal });
  assert.notEqual(recovered.isError, true);
});

test("hybrid sessions on one store use their own HTTPS trust and bearer credentials", { timeout: 60_000 }, async (t) => {
  const dir = await tmp("mg-hybrid-tls-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  useHome(t, path.join(dir, "hosted"));
  const home = path.join(dir, "local");
  const extra = mcpTestEnv({ PATH: process.env["PATH"] ?? "", MARGRAVE_HOME: home });

  const preload = path.join(dir, "first-bridge.mjs");
  await writeFile(preload, 'if (process.argv.includes("--internal-mcp-backend")) process.exit(77);');
  const local = new Client({ name: "local-test", version: "1" });
  t.after(() => local.close());
  await local.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", preload, CLI, "mcp"],
      env: extra,
    }),
    { signal: t.signal },
  );

  const origins = [];
  for (const suffix of ["a", "b"]) {
    const key = path.join(dir, `key-${suffix}.pem`);
    const cert = path.join(dir, `cert-${suffix}.pem`);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-keyout",
        key,
        "-out",
        cert,
        "-subj",
        `/CN=fixture-${suffix}`,
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const seen = new Set<string | undefined>();
    const server = createTlsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
      seen.add(req.headers.authorization);
      serveHosted(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    });
    const address = server.address();
    assert.ok(address && "object" === typeof address);
    origins.push({ cert, seen, token: `test-${suffix}`, endpoint: `https://127.0.0.1:${address.port}/mcp` });
  }

  const connect = async (endpoint: string, token: string, cert: string) => {
    const client = new Client({ name: "hybrid-test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp", "--hosted-url", endpoint],
        env: { ...extra, MARGRAVE_HOSTED_TOKEN: token, NODE_EXTRA_CA_CERTS: cert },
      }),
      { signal: t.signal },
    );
    return client;
  };
  const clients = await Promise.all(origins.map(({ endpoint, token, cert }) => connect(endpoint, token, cert)));
  assert.ok(origins.every(({ seen }) => 0 === seen.size));
  const search = (client: Client) =>
    client.callTool({ name: "hosted_find_skills", arguments: { task: "check catalog", category: "general" } }, { signal: t.signal });
  for (const result of await Promise.all(clients.map(search))) assert.notEqual(result.isError, true, JSON.stringify(result.content));
  const [a, b] = origins;
  assert.ok(a && b);
  const wrongTrust = await connect(a.endpoint, "test-rejected", b.cert);
  assert.equal((await search(wrongTrust)).isError, true);
  for (const { seen, token } of origins) assert.deepEqual(seen, new Set([`Bearer ${token}`]));
  assert.equal((await local.listTools()).tools.length, 3);
});
