import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";
import { MAX_SESSION_SETTINGS, SocketTransport, observeLines, readLine, sendLine } from "../src/mcp-framing.ts";

test("MCP handshake reads one line and preserves following bytes", async () => {
  const stream = new PassThrough();
  const socket = stream as unknown as Socket;
  const line = readLine(socket, 1000, 10);
  stream.write("hel");
  stream.write("lo\nnext");
  assert.equal(await line, "hello");
  assert.equal(stream.read()?.toString(), "next");
  for (const event of ["data", "error", "end", "close"]) assert.equal(stream.listenerCount(event), 0);
  stream.destroy();
});

test("MCP handshake rejects oversized, closed, and timed out connections", async () => {
  const exact = new PassThrough();
  const exactLine = readLine(exact as unknown as Socket, 1000, 3);
  exact.write("abc");
  exact.write("\nnext");
  assert.equal(await exactLine, "abc");
  assert.equal(exact.read()?.toString(), "next");
  exact.destroy();

  const oversized = new PassThrough();
  const tooLarge = readLine(oversized as unknown as Socket, 1000, 3);
  oversized.write("four");
  await assert.rejects(tooLarge, /handshake is too large/u);
  oversized.destroy();

  const oversizedLine = new PassThrough();
  const tooLargeLine = readLine(oversizedLine as unknown as Socket, 1000, 3);
  oversizedLine.write("four\n");
  await assert.rejects(tooLargeLine, /handshake is too large/u);
  oversizedLine.destroy();

  const closed = new PassThrough();
  const ended = readLine(closed as unknown as Socket, 1000);
  closed.end();
  await assert.rejects(ended, /connection closed during handshake/u);
  closed.destroy();

  const stalled = new PassThrough();
  await assert.rejects(readLine(stalled as unknown as Socket, 1, 10, "settings"), /settings timed out/u);
  stalled.destroy();
});

test("MCP handshake resumes paused sockets and handles empty lines and socket events", async () => {
  const paused = new PassThrough();
  paused.pause();
  const empty = readLine(paused as unknown as Socket, 1000, 3);
  paused.write("\nnext");
  assert.equal(await empty, "");
  assert.equal(paused.read()?.toString(), "next");
  paused.destroy();
  for (const event of ["end", "close"] as const) {
    const stream = new PassThrough();
    const pending = readLine(stream as unknown as Socket, 1000);
    stream.emit(event);
    await assert.rejects(pending, /connection closed during handshake/u);
    stream.destroy();
  }
  const stream = new PassThrough();
  const pending = readLine(stream as unknown as Socket, 1000);
  const failure = new Error("socket failure");
  stream.emit("error", failure);
  await assert.rejects(pending, (error) => error === failure);
  stream.destroy();
  const timeout = new PassThrough();
  await assert.rejects(readLine(timeout as unknown as Socket, 1), /local MCP handshake timed out/u);
  assert.equal(timeout.isPaused(), true);
  timeout.destroy();
  const completed = new PassThrough();
  const line = readLine(completed as unknown as Socket, 5);
  completed.write("done\n");
  assert.equal(await line, "done");
  completed.resume();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(completed.isPaused(), false);
  completed.destroy();
});

test("MCP socket transport delivers messages and closes its socket", async (t) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const connection = once(server, "connection");
  const address = server.address();
  assert.ok(address && "object" === typeof address);
  const client = createConnection(address.port, "127.0.0.1");
  const [socket] = (await connection) as [Socket];
  t.after(() => {
    client.destroy();
    socket.destroy();
    server.close();
  });
  const transport = new SocketTransport(socket);
  let closed = 0;
  transport.onclose = () => {
    closed++;
  };
  await transport.start();
  const data = once(client, "data");
  await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const [bytes] = (await data) as [Buffer];
  assert.deepEqual(JSON.parse(bytes.toString()), { jsonrpc: "2.0", method: "notifications/initialized" });
  const ended = once(client, "end");
  await transport.close();
  assert.equal(closed, 1);
  await ended;
});

test("MCP handshake and session settings enforce their size limits", async () => {
  const handshake = new PassThrough();
  const handshakeLine = readLine(handshake as unknown as Socket, 1000);
  handshake.write(`${"x".repeat(16_384)}\n`);
  assert.equal((await handshakeLine).length, 16_384);
  handshake.destroy();
  const tooLarge = new PassThrough();
  const overflow = readLine(tooLarge as unknown as Socket, 1000);
  tooLarge.write("x".repeat(16_385));
  await assert.rejects(overflow, /handshake is too large/u);
  tooLarge.destroy();
  assert.equal(MAX_SESSION_SETTINGS, 1024 * 1024);
  const settings = new PassThrough();
  const settingsLine = readLine(settings as unknown as Socket, 1000, MAX_SESSION_SETTINGS, "settings");
  settings.write("x".repeat(1024 * 1024 + 1));
  await assert.rejects(settingsLine, /handshake is too large/u);
  settings.destroy();
});

test("MCP lines serialize and observe split UTF-8 messages", () => {
  const stream = new PassThrough();
  sendLine(stream as unknown as Socket, { message: "hello" });
  assert.equal(stream.read()?.toString(), '{"message":"hello"}\n');
  stream.destroy();

  const messages: unknown[] = [];
  let oversized = 0;
  const observe = observeLines(
    (message) => messages.push(message),
    () => oversized++,
  );
  const frame = Buffer.from('{"jsonrpc":"2.0","method":"café"}\n');
  const split = frame.indexOf(0xc3) + 1;
  observe(frame.subarray(0, split));
  assert.equal(messages.length, 0);
  observe(frame.subarray(split));
  observe(Buffer.from('invalid\n{"jsonrpc":"2.0","method":"second"}\n'));
  assert.deepEqual(messages, [
    { jsonrpc: "2.0", method: "café" },
    { jsonrpc: "2.0", method: "second" },
  ]);
  observe(Buffer.from('\n{"jsonrpc":"2.0","method":"third"}\n{"jsonrpc":"2.0","method":"fourth"}\n'));
  assert.deepEqual(messages.slice(-2), [
    { jsonrpc: "2.0", method: "third" },
    { jsonrpc: "2.0", method: "fourth" },
  ]);
  const prefix = '{"jsonrpc":"2.0","method":"';
  const suffix = '"}';
  const exactFrame = prefix + "x".repeat(10 * 1024 * 1024 - Buffer.byteLength(prefix + suffix)) + suffix;
  observe(Buffer.from(`${exactFrame}\n`));
  assert.equal((messages.at(-1) as { method: string }).method.length, 10 * 1024 * 1024 - prefix.length - suffix.length);
  const before = messages.length;
  observe(Buffer.from(`\n${exactFrame}\n`));
  assert.equal(messages.length, before + 1);
  assert.equal(oversized, 0);
  observe(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
  assert.equal(oversized, 1);
  observe(Buffer.from('{"jsonrpc":"2.0","method":"after-partial"}\n'));
  assert.equal((messages.at(-1) as { method: string }).method, "after-partial");
  observe(Buffer.concat([Buffer.alloc(10 * 1024 * 1024 + 1, 0x61), Buffer.from('\n{"jsonrpc":"2.0","method":"after-line"}\n')]));
  assert.equal(oversized, 2);
  observe(Buffer.alloc(0));
  assert.equal((messages.at(-1) as { method: string }).method, "after-line");
  assert.doesNotThrow(() => observeLines(() => {})(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61)));
});
