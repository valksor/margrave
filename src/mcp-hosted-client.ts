import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { getCACertificates } from "node:tls";
import { Client, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Agent, fetch } from "undici";

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const FAILURE: CallToolResult = {
  content: [{ type: "text", text: "The hosted endpoint is unavailable. Check the endpoint settings." }],
  isError: true,
};
const AUTH_FAILURE: CallToolResult = {
  content: [{ type: "text", text: "Hosted authentication failed. Check the endpoint and token settings." }],
  isError: true,
};

export interface HostedSettings {
  url: string;
  token?: string;
  ca?: string[];
}

export function validateHostedSettings(settings: HostedSettings): void {
  let url: URL;
  try {
    url = new URL(settings.url);
  } catch {
    throw new Error("Invalid hosted endpoint settings.");
  }
  const authority = settings.url.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1];
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = "localhost" === host || "::1" === host || (4 === isIP(host) && host.startsWith("127."));
  if (
    !authority ||
    authority.includes("@") ||
    url.username ||
    url.password ||
    settings.url.includes("#") ||
    ("https:" !== url.protocol && !("http:" === url.protocol && loopback && settings.token === undefined)) ||
    (settings.token !== undefined && !/^[-A-Za-z0-9._~+/]+=*$/.test(settings.token))
  ) {
    throw new Error("Invalid hosted endpoint or token settings.");
  }
}

export interface HostedClient {
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
  close(): Promise<void>;
}

function limitBody(response: Response): Response {
  if (null === response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error("Hosted response is too large.");
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, response);
}

function createHttpTransport(
  url: URL,
  headers: { authorization: string } | undefined,
  dispatcher: Agent,
  requestContext: AsyncLocalStorage<AbortSignal>,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers, redirect: "error" },
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        dispatcher,
        redirect: "error",
        signal: AbortSignal.any(
          [init?.signal, requestContext.getStore(), AbortSignal.timeout(TIMEOUT_MS)].filter((signal): signal is AbortSignal =>
            Boolean(signal),
          ),
        ),
      }).then(limitBody),
  });
}

export function createHostedClient(settings: HostedSettings, version: string): HostedClient {
  validateHostedSettings(settings);
  const url = new URL(settings.url);
  const headers = settings.token === undefined ? undefined : { authorization: `Bearer ${settings.token}` };
  const dispatcher = new Agent({
    connect: settings.ca?.length ? { ca: [...getCACertificates("default"), ...settings.ca] } : undefined,
  });
  const closed = new AbortController();
  const requestContext = new AsyncLocalStorage<AbortSignal>();
  let transport: StreamableHTTPClientTransport | undefined;
  let connection: Promise<Client> | undefined;
  let closing: Promise<void> | undefined;

  function connect(): Promise<Client> {
    if (connection) return connection;
    const client = new Client({ name: "margrave", version });
    const connectSignal = AbortSignal.any([closed.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const current = createHttpTransport(url, headers, dispatcher, requestContext);
    transport = current;
    const pending = requestContext
      .run(connectSignal, () => client.connect(current, { signal: connectSignal, timeout: TIMEOUT_MS }))
      .then(() => client)
      .catch(async (error: unknown) => {
        if (closed.signal.aborted) throw error;
        if (transport === current) {
          transport = undefined;
          connection = undefined;
        }
        await current.close();
        throw error;
      });
    connection = pending;
    return pending;
  }

  return {
    async callTool(name, args, requestSignal) {
      const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(TIMEOUT_MS), ...(requestSignal ? [requestSignal] : [])]);
      if (signal.aborted) return FAILURE;
      try {
        const client = await new Promise<Client>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          connect()
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", abort));
        });
        signal.throwIfAborted();
        const current = transport;
        try {
          return await requestContext.run(signal, () => client.callTool({ name, arguments: args }, { signal, timeout: TIMEOUT_MS }));
        } catch (error) {
          if (error instanceof SdkHttpError && 404 === error.status && current && transport === current) {
            connection = undefined;
            transport = undefined;
            await current.close();
          }
          throw error;
        }
      } catch (error) {
        if (error instanceof SdkHttpError && (401 === error.status || 403 === error.status)) return AUTH_FAILURE;
        return FAILURE;
      }
    },
    close() {
      if (closing) return closing;
      closed.abort();
      const current = transport;
      closing = (async () => {
        try {
          if (current?.sessionId) await current.terminateSession();
        } catch {
          /* Termination is best effort. */
        } finally {
          await current?.close();
          await dispatcher.destroy();
        }
      })();
      return closing;
    },
  };
}
