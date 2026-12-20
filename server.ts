import { join, extname } from "node:path";
import { handleApi, failureMessage, sendJson, PAGE_ROUTES } from "./lib/http";
import { DEFAULT_MODEL } from "./lib/ai";
import { BuzzerHub, type WsData } from "./lib/buzzer";

// Render sets PORT and needs the server on 0.0.0.0. Locally, keep 127.0.0.1:4780.
const PORT = Number(process.env.PORT || process.env.TOSS_UP_PORT || 4780);
const HOST = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
const PUBLIC_DIR = join(import.meta.dir, "public");
const SERVER_KEY = process.env.OPENROUTER_API_KEY?.trim() ?? "";
const AI = {
  apiKey: SERVER_KEY,
  model: process.env.OPENROUTER_MODEL,
  baseUrl: process.env.OPENROUTER_BASE_URL,
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

async function serveStatic(pathname: string): Promise<Response> {
  let rel = PAGE_ROUTES[pathname] ?? pathname.replace(/^\/+/, "");
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (rel.includes("..") || rel.startsWith("/")) {
    return new Response("Not found", { status: 404 });
  }
  const file = Bun.file(join(PUBLIC_DIR, rel));
  if (!(await file.exists())) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(file, {
    headers: {
      "content-type": MIME[extname(rel).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
    },
  });
}

const hub = new BuzzerHub();

const server = Bun.serve<WsData>({
  port: PORT,
  hostname: HOST,
  idleTimeout: 60,
  websocket: hub.websocket,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/ws") {
      const upgraded = srv.upgrade(req, {
        data: { roomCode: null, role: null, teamId: null },
      });
      if (upgraded) return undefined;
      return new Response("Expected a WebSocket connection.", { status: 400 });
    }

    try {
      const api = await handleApi(req, url, AI);
      if (api) return api;
      return await serveStatic(path);
    } catch (err) {
      return sendJson({ error: failureMessage(err) }, 500);
    }
  },
});

console.log(`Toss-Up is running at ${server.url}`);
console.log(
  SERVER_KEY
    ? `AI grading: on, model ${AI.model?.trim() || DEFAULT_MODEL}`
    : "AI grading: off until OPENROUTER_API_KEY is set (or add a key in Settings).",
);
