import { PUBLIC_QUESTIONS, QUESTION_BY_ID, QUESTIONS } from "./questions";
import { displayAnswer, localFeedback } from "./grade";
import { DEFAULT_MODEL, GRADE_LIMIT_MS, aiFeedback, aiTutor, isTimeoutError } from "./ai";

/** AI settings for one request. The local server reads them from .env; the Worker from its env. */
export type ApiConfig = {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  /** Live buzzer rooms need the Bun server. A Sites Worker sets this to false. */
  buzzer?: boolean;
};

/** HTML file for each clean URL, relative to public/. Shared by the Bun server and the Worker. */
export const PAGE_ROUTES: Record<string, string> = {
  "/": "index.html",
  "/buzzer": "buzzer.html",
  "/buzzer/": "buzzer.html",
};

export function sendJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (raw.length > 24_000) throw new Error("Request body is too large.");
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function pickKey(body: Record<string, unknown>, req: Request, fallback: string): string {
  const header = req.headers.get("x-openrouter-key")?.trim();
  if (header) return header;
  const fromBody = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  return fromBody || fallback;
}

export function failureMessage(err: unknown): string {
  if (isTimeoutError(err)) return "the request took too long.";
  const raw = err instanceof Error ? err.message : String(err);
  if (/free-models-per-day/i.test(raw)) {
    return "the free daily limit is used up. Add credits on OpenRouter for 1,000 free checks a day, or try again tomorrow.";
  }
  if (/rate.?limit|429/i.test(raw)) return "the free model is busy. Try again in a moment.";
  if (/401|unauthor|invalid.*key/i.test(raw)) return "the key was refused. Check the key in Settings.";
  return raw.replace(/\b(sk-[A-Za-z0-9-]+)\b/g, "[key]").slice(0, 240);
}

/**
 * Handles every /api route. Returns null when the path is not an API route,
 * so the caller can serve a static file instead. Shared by the Bun server
 * and the Sites Worker.
 */
export async function handleApi(req: Request, url: URL, config: ApiConfig = {}): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/api" && !path.startsWith("/api/")) return null;
  const serverKey = config.apiKey?.trim() ?? "";

  try {
    if (path === "/api/health") {
      return sendJson({ ok: true, questions: QUESTIONS.length });
    }

    if (path === "/api/config" && req.method === "GET") {
      return sendJson({
        aiReady: Boolean(serverKey),
        model: config.model?.trim() || DEFAULT_MODEL,
        questions: QUESTIONS.length,
        buzzer: config.buzzer !== false,
      });
    }

    if (path === "/api/questions" && req.method === "GET") {
      return sendJson({ questions: PUBLIC_QUESTIONS });
    }

    if (path === "/api/hint" && req.method === "GET") {
      const q = QUESTION_BY_ID.get(url.searchParams.get("id") ?? "");
      if (!q) return sendJson({ error: "Unknown question." }, 404);
      return sendJson({ hint: q.steps[0] });
    }

    if (path === "/api/reveal" && req.method === "GET") {
      const q = QUESTION_BY_ID.get(url.searchParams.get("id") ?? "");
      if (!q) return sendJson({ error: "Unknown question." }, 404);
      return sendJson({
        answer: displayAnswer(q),
        steps: q.steps,
        source: q.source,
      });
    }

    // What the browser needs to check an answer with its own AI model.
    if (path === "/api/solution" && req.method === "GET") {
      const q = QUESTION_BY_ID.get(url.searchParams.get("id") ?? "");
      if (!q) return sendJson({ error: "Unknown question." }, 404);
      return sendJson({
        answer: q.answer,
        letter: q.letter,
        accept: q.accept ?? [],
        steps: q.steps,
        source: q.source,
      });
    }

    if (path === "/api/grade" && req.method === "POST") {
      const startedAt = performance.now();
      const body = await readJson(req);
      const q = QUESTION_BY_ID.get(typeof body.id === "string" ? body.id : "");
      if (!q) return sendJson({ error: "Unknown question." }, 404);

      const answer = typeof body.answer === "string" ? body.answer.trim().slice(0, 400) : "";
      if (!answer) return sendJson({ error: "Type an answer first." }, 400);

      const key = pickKey(body, req, serverKey);
      const model = typeof body.model === "string" ? body.model : config.model;

      const elapsed = () => Math.round(performance.now() - startedAt);

      // The browser waited past 3.2 s for its AI check and needs the exact check.
      if (body.localOnly === true) {
        return sendJson({ ...localFeedback(q, answer), elapsedMs: elapsed() });
      }

      if (!key) {
        return sendJson(
          { error: "AI grading is off. Set up AI in Settings to check answers." },
          400,
        );
      }

      try {
        const feedback = await aiFeedback({
          question: q,
          userAnswer: answer,
          key,
          model,
          baseUrl: config.baseUrl,
          deadlineMs: GRADE_LIMIT_MS,
        });
        return sendJson({ ...feedback, elapsedMs: elapsed() });
      } catch (err) {
        // Only a real timeout, or a check that ran past 3.2 s, uses the built-in check.
        if (elapsed() >= GRADE_LIMIT_MS || isTimeoutError(err)) {
          return sendJson({ ...localFeedback(q, answer), elapsedMs: elapsed() });
        }
        return sendJson({ error: `AI check failed: ${failureMessage(err)}` }, 502);
      }
    }

    if (path === "/api/talk" && req.method === "POST") {
      const body = await readJson(req);
      const q = QUESTION_BY_ID.get(typeof body.id === "string" ? body.id : "");
      if (!q) return sendJson({ error: "Unknown question." }, 404);

      const key = pickKey(body, req, serverKey);
      if (!key) {
        return sendJson(
          { error: "Add a free OpenRouter key in Settings to talk this question through." },
          400,
        );
      }

      const historyRaw = Array.isArray(body.history) ? body.history : [];
      let history = historyRaw
        .filter(
          (m): m is { role: "user" | "assistant"; content: string } =>
            Boolean(m) &&
            typeof m === "object" &&
            (m as { role?: unknown }).role !== undefined &&
            ((m as { role?: unknown }).role === "user" ||
              (m as { role?: unknown }).role === "assistant") &&
            typeof (m as { content?: unknown }).content === "string",
        )
        .map((m) => ({ role: m.role, content: m.content }));

      if (!history.length && body.walkthrough === true) {
        history = [{ role: "user", content: "Walk me through this one. Start at the first step." }];
      }
      if (!history.length) return sendJson({ error: "Ask a question first." }, 400);

      try {
        const reply = await aiTutor({
          question: q,
          userAnswer:
            typeof body.answer === "string" ? body.answer.trim().slice(0, 400) : "",
          history,
          key,
          model: typeof body.model === "string" ? body.model : config.model,
          baseUrl: config.baseUrl,
        });
        return sendJson(reply);
      } catch (err) {
        return sendJson({ error: `The tutor is busy. ${failureMessage(err)}` }, 502);
      }
    }

    return sendJson({ error: "Unknown endpoint." }, 404);
  } catch (err) {
    return sendJson({ error: failureMessage(err) }, 500);
  }
}
