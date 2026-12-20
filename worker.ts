/**
 * Freebuff cloud (Sites) entry. The site runs as one Cloudflare Worker plus the
 * static files in public/. `bun run build` bundles this file to
 * dist/worker.js, and freebuff-site.json describes the deploy.
 *
 * Solo practice, AI grading and saved runs work here. Live buzzer rooms do not:
 * a Worker cannot keep shared WebSocket rooms in memory (a socket opened by one
 * request cannot be written from another request). Use the local Bun server
 * for live buzzer matches.
 */
import { handleApi, sendJson, PAGE_ROUTES } from "./lib/http";

type AssetsBinding = { fetch(request: Request): Promise<Response> };

export type WorkerEnv = {
  ASSETS: AssetsBinding;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_BASE_URL?: string;
};

async function serveAsset(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const headers = new Headers();
  for (const name of ["if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const page = PAGE_ROUTES[url.pathname];
  const target = new URL(page ? `/${page}` : `${url.pathname}${url.search}`, url);
  const response = await env.ASSETS.fetch(new Request(target, { method: request.method, headers }));
  if (response.status === 304) return response;
  if (response.status === 404) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const outHeaders = new Headers(response.headers);
  // Files are not content-hashed, so browsers should revalidate after a deploy.
  outHeaders.set("cache-control", "no-cache");
  return new Response(response.body, { status: response.status, headers: outHeaders });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/ws") {
      return sendJson(
        { error: "Live buzzer rooms need the local Toss-Up server. Run bun run start and open /buzzer there." },
        503,
      );
    }

    const api = await handleApi(request, url, {
      apiKey: env.OPENROUTER_API_KEY?.trim() ?? "",
      model: env.OPENROUTER_MODEL,
      baseUrl: env.OPENROUTER_BASE_URL,
      buzzer: false,
    });
    if (api) return api;
    return serveAsset(request, url, env);
  },
};
