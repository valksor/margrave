import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { parseJSONRPCMessage } from "@modelcontextprotocol/server";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export const HANDSHAKE_MS = 10_000;
export const MAX_HANDSHAKE = 16_384;
export const MAX_SESSION_SETTINGS = 1024 * 1024;
const MAX_MCP_FRAME = 10 * 1024 * 1024;

export function readLine(socket: Socket, timeout = HANDSHAKE_MS, maximum = MAX_HANDSHAKE, waitFor = "handshake"): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error(`local MCP ${waitFor} timed out`)), timeout);
    const finish = (error?: Error, line?: string): void => {
      clearTimeout(timer);
      socket.pause();
      socket.off("data", onData);
      socket.off("error", finish);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (error !== undefined) reject(error);
      else resolve(line!);
    };
    const onEnd = (): void => finish(new Error("local MCP connection closed during handshake"));
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end > maximum || (0 > end && buffer.length > maximum)) {
        finish(new Error("local MCP handshake is too large"));
      } else if (0 <= end) {
        const rest = buffer.subarray(end + 1);
        socket.pause();
        if (0 < rest.length) socket.unshift(rest);
        finish(undefined, buffer.subarray(0, end).toString("utf8"));
      }
    };
    socket.on("data", onData);
    socket.once("error", finish);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.resume();
  });
}

export function sendLine(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

export class SocketTransport extends StdioServerTransport {
  private readonly socket: Socket;

  constructor(socket: Socket) {
    super(socket, socket, { maxBufferSize: MAX_MCP_FRAME });
    this.socket = socket;
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      this.socket.destroySoon();
    }
  }
}

export function observeLines(onMessage: (message: JSONRPCMessage) => void, onOversize?: () => void): (chunk: Buffer) => void {
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buffer += decoder.write(chunk);
    for (;;) {
      const end = buffer.indexOf("\n");
      const line = 0 > end ? buffer : buffer.slice(0, end);
      if (0 <= end) buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > MAX_MCP_FRAME) {
        if (0 > end) buffer = "";
        onOversize?.();
        return;
      }
      if (0 > end) return;
      try {
        onMessage(parseJSONRPCMessage(JSON.parse(line)));
      } catch {
        // The SDK handles malformed MCP messages.
      }
    }
  };
}
