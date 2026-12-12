import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createHostedClient, validateHostedSettings } from "../src/mcp-hosted-client.ts";

function serve(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): ReturnType<typeof createServer> {
  return createServer((req, res) => {
    void handler(req, res).catch((error: Error) => {
      res.destroy(error);
    });
  });
}

test("validates endpoint and token without exposing values", () => {
  for (const settings of [
    { url: "https://example.com/mcp", token: "abc-123" },
    { url: "http://127.0.0.2/mcp" },
    { url: "http://[::1]/mcp" },
    { url: "http://localhost/mcp" },
  ])
    assert.doesNotThrow(() => validateHostedSettings(settings));
  for (const settings of [
    { url: "http://example.com/secret" },
    { url: "http://127.example.com/secret" },
    { url: "http://128.0.0.1/secret" },
    { url: "http://localhost/secret", token: "secret" },
    { url: " https://example.com/secret" },
    { url: "https://@example.com/secret" },
    { url: "https://:@example.com/secret" },
    { url: "https://secret@example.com" },
    { url: "https://example.com/#secret" },
    { url: "ftp://example.com/secret" },
    { url: "ftp://localhost/secret" },
    { url: "not a url secret" },
    { url: "https://example.com", token: "secret\n" },
    { url: "https://example.com", token: "!secret" },
    { url: "https://example.com", token: "" },
  ])
    assert.throws(
      () => validateHostedSettings(settings),
      (error: Error) => /^Invalid hosted endpoint(?: or token)? settings\.$/u.test(error.message) && !error.message.includes("secret"),
    );
  assert.throws(() => createHostedClient({ url: "http://example.com", token: "fixture" }, "1"), /Invalid hosted endpoint/u);
});

test("hosted HTTPS requires trusted certificates and forwards bearer credentials", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "mg-hosted-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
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
      "/CN=fixture",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const authorizations: (string | undefined)[] = [];
  const server = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    void (async () => {
      authorizations.push(req.headers.authorization);
      if ("GET" === req.method) return void res.writeHead(405).end();
      if ("DELETE" === req.method) return void res.writeHead(204).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body) as { id?: number; method: string };
      if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
      const result =
        "initialize" === message.method
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { content: [{ type: "text", text: "trusted" }] };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    })().catch((error: Error) => res.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const untrusted = createHostedClient({ url }, "1");
  assert.equal((await untrusted.callTool("test", {})).isError, true);
  await untrusted.close();
  assert.deepEqual(authorizations, []);
  const trusted = createHostedClient({ url, token: "fixture-token", ca: [await readFile(cert, "utf8")] }, "1");
  assert.deepEqual((await trusted.callTool("test", {})).content, [{ type: "text", text: "trusted" }]);
  await trusted.close();
  assert.ok(0 < authorizations.length);
  assert.ok(authorizations.every((value) => "Bearer fixture-token" === value));
  authorizations.length = 0;
  const anonymous = createHostedClient({ url, ca: [await readFile(cert, "utf8")] }, "1");
  assert.deepEqual((await anonymous.callTool("test", {})).content, [{ type: "text", text: "trusted" }]);
  await anonymous.close();
  assert.ok(0 < authorizations.length);
  assert.ok(authorizations.every((value) => value === undefined));
});

test("hosted call cancellation rejects a response that arrives after abort", async (t) => {
  const entered = Promise.withResolvers<void>();
  let response: ServerResponse | undefined;
  let requestId: number | undefined;
  const server = serve(async (req, res) => {
    if ("GET" === req.method) return void res.writeHead(405).end();
    if ("DELETE" === req.method) return void res.writeHead(204).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
    if ("initialize" === message.method) {
      res.setHeader("content-type", "application/json");
      return void res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
        }),
      );
    }
    response = res;
    requestId = message.id;
    entered.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const client = createHostedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }, "1");
  t.after(() => client.close());
  const controller = new AbortController();
  const pending = client.callTool("stall", {}, controller.signal);
  await entered.promise;
  controller.abort();
  response?.setHeader("content-type", "application/json");
  response?.end(JSON.stringify({ jsonrpc: "2.0", id: requestId, result: { content: [{ type: "text", text: "late" }] } }));
  assert.equal((await pending).isError, true);
});

test("shares initialization, preserves results, recovers, cancels and terminates", async (t) => {
  const methods: string[] = [];
  let stall: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let disconnected = Promise.withResolvers<void>();
  const server = serve(async (req, res) => {
    if ("DELETE" === req.method) {
      methods.push("DELETE");
      res.writeHead(204).end();
      return;
    }
    if ("GET" === req.method) {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; clientInfo?: { name: string } } };
    methods.push(message.method);
    if ("notifications/initialized" === message.method) {
      res.writeHead(202).end();
      return;
    }
    if ("initialize" === message.method) {
      assert.equal(message.params?.clientInfo?.name, "margrave");
      await new Promise((resolve) => setTimeout(resolve, 30));
      res.setHeader("mcp-session-id", "session-1");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
        }),
      );
      return;
    }
    if (stall) {
      res.on("close", disconnected.resolve);
      stall.resolve();
      return;
    }
    if ("large" === message.params?.name) {
      res
        .writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" })
        .end(
          gzipSync(
            JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "x".repeat(9 * 1024 * 1024) }] } }),
          ),
        );
      return;
    }
    if ("limit" === message.params?.name) {
      const empty = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "" }] } });
      const response = JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "x".repeat(8 * 1024 * 1024 - Buffer.byteLength(empty)) }] },
      });
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(response));
      return;
    }
    if ("fail" === message.params?.name) {
      res.writeHead(503).end("private endpoint details");
      return;
    }
    if ("expired" === message.params?.name) {
      res.writeHead(404).end();
      return;
    }
    if ("auth" === message.params?.name) {
      res.writeHead(401).end();
      return;
    }
    if ("forbidden" === message.params?.name) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: message.params?.name }], structuredContent: { value: 1 }, isError: true },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const settings = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
  const unused = createHostedClient(settings, "0.6.5");
  assert.equal((await unused.callTool("cancelled", {}, AbortSignal.abort())).isError, true);
  const closed = unused.close();
  assert.equal(unused.close(), closed);
  await closed;
  assert.equal((await unused.callTool("closed", {})).isError, true);
  assert.deepEqual(methods, []);
  const client = createHostedClient(settings, "0.6.5");
  const results = await Promise.all([client.callTool("one", {}), client.callTool("two", {})]);
  assert.equal(methods.filter((method) => "initialize" === method).length, 1);
  assert.deepEqual(results[0], { content: [{ type: "text", text: "one" }], structuredContent: { value: 1 }, isError: true });
  assert.deepEqual(await client.callTool("fail", {}), {
    content: [{ type: "text", text: "The hosted endpoint is unavailable. Check the endpoint settings." }],
    isError: true,
  });
  for (const name of ["auth", "forbidden"]) {
    assert.deepEqual(await client.callTool(name, {}), {
      content: [{ type: "text", text: "Hosted authentication failed. Check the endpoint and token settings." }],
      isError: true,
    });
  }
  assert.equal((await client.callTool("expired", {})).isError, true);
  assert.equal((await client.callTool("recover", {})).content[0]?.type, "text");
  assert.equal(methods.filter((method) => "initialize" === method).length, 2);
  assert.equal(methods.filter((method) => "tools/call" === method).length, 7);
  const atLimit = await client.callTool("limit", {});
  assert.equal(atLimit.isError, undefined);
  assert.equal((atLimit.content[0] as { text: string }).text.length > 8 * 1024 * 1024 - 1024, true);
  assert.equal((await client.callTool("large", {})).isError, true);
  assert.match(JSON.stringify(await client.callTool("recover", {})), /recover/u);
  stall = Promise.withResolvers<void>();
  const controller = new AbortController();
  const pending = client.callTool("stall", {}, controller.signal);
  await stall.promise;
  controller.abort();
  assert.equal((await pending).isError, true);
  await disconnected.promise;
  stall = Promise.withResolvers<void>();
  disconnected = Promise.withResolvers<void>();
  const pendingOnClose = client.callTool("close", {});
  await stall.promise;
  await client.close();
  await disconnected.promise;
  assert.equal((await pendingOnClose).isError, true);
  assert.equal(methods.filter((method) => "DELETE" === method).length, 1);
});

test("aborts a stalled negotiation at the deadline and permits recovery", { timeout: 30_000 }, async (t) => {
  let stall = true;
  let aborted = false;
  let onStall: (() => void) | undefined;
  const server = serve(async (req, res) => {
    if ("GET" === req.method) return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (stall) {
      res.on("close", () => {
        aborted = true;
      });
      onStall?.();
      return;
    }
    if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
    res.setHeader("content-type", "application/json");
    const result =
      "initialize" === message.method
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { content: [{ type: "text", text: "recovered" }] };
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const settings = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
  const client = createHostedClient(settings, "1");
  assert.equal((await client.callTool("stall", {})).isError, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(aborted, true);
  stall = false;
  assert.equal((await client.callTool("recover", {})).content[0]?.type, "text");
  await client.close();

  stall = true;
  const entered = new Promise<void>((resolve) => {
    onStall = resolve;
  });
  const cancelled = createHostedClient(settings, "1");
  const pending = cancelled.callTool("close during negotiation", {});
  await Promise.race([entered, pending.then(() => assert.fail("the hosted call settled before it reached the fixture"))]);
  await cancelled.close();
  assert.equal((await pending).isError, true);
});

test("controlled deadline aborts hosted negotiation and permits recovery", async (t) => {
  let deadline = new AbortController();
  const durations: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    durations.push(milliseconds);
    return deadline.signal;
  });
  let stall = true;
  let entered = Promise.withResolvers<void>();
  const server = serve(async (req, res) => {
    if ("GET" === req.method) return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (stall) {
      entered.resolve();
      return;
    }
    if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
    res.setHeader("content-type", "application/json");
    const result =
      "initialize" === message.method
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { content: [{ type: "text", text: "recovered" }] };
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const client = createHostedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }, "1");
  t.after(() => client.close());
  const pending = client.callTool("stall", {});
  await Promise.race([entered.promise, pending.then(() => assert.fail("the hosted call settled before it reached the fixture"))]);
  assert.ok(0 < durations.length);
  assert.ok(durations.every((duration) => 10_000 === duration));
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  assert.equal((await pending).isError, true);
  deadline = new AbortController();
  stall = false;
  assert.equal((await client.callTool("recover", {})).content[0]?.type, "text");
  await client.close();
  stall = true;
  entered = Promise.withResolvers<void>();
  const cancelled = createHostedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }, "1");
  t.after(() => cancelled.close());
  const pendingClose = cancelled.callTool("close during negotiation", {});
  await Promise.race([entered.promise, pendingClose.then(() => assert.fail("the hosted call settled before it reached the fixture"))]);
  await cancelled.close();
  assert.equal((await pendingClose).isError, true);
});

test("closing a hosted client cancels in-flight calls before session termination completes", async (t) => {
  const entered = Promise.withResolvers<void>();
  const terminating = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pendingResponse: ServerResponse | undefined;
  let pendingId: number | undefined;
  const server = serve(async (req, res) => {
    if ("GET" === req.method) return void res.writeHead(405).end();
    if ("DELETE" === req.method) {
      pendingResponse?.setHeader("content-type", "application/json");
      pendingResponse?.end(JSON.stringify({ jsonrpc: "2.0", id: pendingId, result: { content: [{ type: "text", text: "late" }] } }));
      terminating.resolve();
      await release.promise;
      return void res.writeHead(204).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
    if ("initialize" === message.method) {
      res.setHeader("mcp-session-id", "session-close");
      res.setHeader("content-type", "application/json");
      return void res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
        }),
      );
    }
    pendingResponse = res;
    pendingId = message.id;
    entered.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    release.resolve();
    server.closeAllConnections();
    server.close();
  });
  const client = createHostedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }, "1");
  const pending = client.callTool("stall", {});
  await entered.promise;
  const closing = client.close();
  await terminating.promise;
  assert.equal((await pending).isError, true);
  release.resolve();
  await closing;
});

test("rejects redirects during POST, GET and DELETE", async (t) => {
  const seen: string[] = [];
  let redirectPost = true;
  let followed = 0;
  const server = serve(async (req, res) => {
    if ("/redirected" === req.url) {
      followed++;
      res.writeHead(204).end();
      return;
    }
    seen.push(req.method!);
    if ("POST" !== req.method || redirectPost) {
      res.writeHead(307, { location: "/redirected" }).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if ("notifications/initialized" === message.method) return void res.writeHead(202).end();
    res.setHeader("content-type", "application/json");
    if ("initialize" === message.method) res.setHeader("mcp-session-id", "session");
    const result =
      "initialize" === message.method
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { content: [{ type: "text", text: "ok" }] };
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const client = createHostedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }, "1");
  assert.equal((await client.callTool("first", {})).isError, true);
  redirectPost = false;
  assert.equal((await client.callTool("second", {})).content[0]?.type, "text");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await client.close();
  assert.ok(seen.includes("GET"));
  assert.ok(seen.includes("DELETE"));
  assert.equal(followed, 0);
});
