import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ("./hosted.ts" === specifier && context.parentURL?.endsWith("/src/serve.ts")) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

export async function handleHostedMcp(request: Request): Promise<Response> {
  const mode = request.headers.get("x-test-mode");
  if ("cookies" === mode) {
    const seen = {
      "set-cookie": request.headers.get("set-cookie"),
      accept: request.headers.get("accept"),
      cookie: request.headers.get("cookie"),
    };
    process.stderr.write(`headers:${JSON.stringify(seen)}\n`);
    return new Response(null, { status: 202 });
  }
  if ("read" === mode || "read-error" === mode) {
    await request.arrayBuffer();
    if ("read-error" === mode) throw new Error("test read error");
    return new Response(null, { status: 202 });
  }
  if ("error" === mode) throw new Error("test handler error");
  if ("abort" === mode || "abort-error" === mode || "abort-cancel" === mode || "abort-null" === mode) {
    process.stderr.write(`ready:${mode}\n`);
    await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    if ("abort-error" === mode) throw new Error("test abort error");
    if ("abort-null" === mode) {
      process.stderr.write("returned:abort-null\n");
      return new Response(null, { status: 202 });
    }
    if ("abort-cancel" === mode) {
      const marker = request.headers.get("x-test-marker");
      return new Response(
        new ReadableStream({
          cancel() {
            if (null !== marker) writeFileSync(marker, "canceled");
          },
        }),
      );
    }
    return new Response("cancel this body");
  }
  if ("stream" === mode) {
    return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([65])) }));
  }
  return new Response(null, { status: 202 });
}
