import type { Question } from "./questions";
import type { Feedback } from "./grade";
import { displayAnswer } from "./grade";
import {
  type ChatMessage,
  GRADE_LIMIT_MS,
  graderMessages,
  parseGrade,
  parseTutor,
  tutorMessages,
  verdictHeadline,
} from "../public/ai-core.js";

export { GRADE_LIMIT_MS };

/** The local Bun server has process.env. A Worker has no process, and passes env values in options. */
const ENV: Record<string, string | undefined> =
  typeof process !== "undefined" && process?.env ? process.env : {};

export const DEFAULT_MODEL =
  ENV.OPENROUTER_MODEL?.trim() || "nvidia/nemotron-3.5-lightning:free";

/** Used when the main free model is busy. */
const FALLBACK_MODEL = "openrouter/free";

/** Chats may take longer. The student is reading the reply. */
const TUTOR_BUDGET_MS = 25_000;

const BASE_URL = ENV.OPENROUTER_BASE_URL?.trim().replace(/\/$/, "") || "https://openrouter.ai/api/v1";

/** Models that accept "reasoning off". It keeps replies small and fast. */
const FAST_MODELS = new Set<string>(
  [DEFAULT_MODEL, FALLBACK_MODEL, ENV.OPENROUTER_MODEL?.trim() ?? ""].filter(Boolean),
);

/** True only for a real aborted request. Error text alone does not count. */
export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

export type TutorReply = {
  lines: string[];
  nextAction: string;
  model: string;
};

async function callOpenRouter(options: {
  key: string;
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  deadlineMs?: number;
  baseUrl?: string;
}): Promise<{ content: string; model: string }> {
  const deadline = Date.now() + (options.deadlineMs ?? 45_000);
  const models = [...new Set([options.model, FALLBACK_MODEL].filter(Boolean))];
  const endpoint = `${options.baseUrl?.trim().replace(/\/$/, "") || BASE_URL}/chat/completions`;
  let lastError: Error | null = null;

  for (const model of models) {
    const remaining = deadline - Date.now();
    if (remaining < 400) break;

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.key}`,
          "content-type": "application/json",
          "http-referer": "http://localhost:4780",
          "x-title": "Toss-Up Science Bowl Trainer",
        },
        body: JSON.stringify({
          model,
          messages: options.messages,
          temperature: 0.2,
          max_tokens: options.maxTokens ?? 400,
          ...(FAST_MODELS.has(model) ? { reasoning: { enabled: false } } : {}),
        }),
        signal: AbortSignal.timeout(remaining),
      });

      if (!res.ok) {
        const body = (await res.text()).slice(0, 240).replace(/\s+/g, " ");
        throw new Error(`OpenRouter ${res.status}: ${body}`);
      }

      const data = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
        error?: { message?: string };
      };
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        throw new Error(data?.error?.message ?? "The model sent an empty reply.");
      }
      return { content, model };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (Date.now() >= deadline - 400) break;
    }
  }

  throw lastError ?? new Error("OpenRouter request failed.");
}

export async function aiFeedback(options: {
  question: Question;
  userAnswer: string;
  key: string;
  model?: string;
  deadlineMs?: number;
  baseUrl?: string;
}): Promise<Feedback> {
  const model = options.model?.trim() || DEFAULT_MODEL;
  const { content, model: usedModel } = await callOpenRouter({
    key: options.key,
    model,
    messages: graderMessages(options.question, options.userAnswer),
    maxTokens: 120,
    deadlineMs: options.deadlineMs ?? GRADE_LIMIT_MS,
    baseUrl: options.baseUrl,
  });

  const { verdict, reason } = parseGrade(content);
  const answer = displayAnswer(options.question);

  return {
    verdict,
    headline: verdictHeadline(verdict, answer),
    reason,
    steps: options.question.steps,
    correctAnswer: answer,
    source: options.question.source,
    mode: "ai",
    model: usedModel,
  };
}

export async function aiTutor(options: {
  question: Question;
  userAnswer: string;
  history: { role: "user" | "assistant"; content: string }[];
  key: string;
  model?: string;
  baseUrl?: string;
}): Promise<TutorReply> {
  const model = options.model?.trim() || DEFAULT_MODEL;
  const { content, model: usedModel } = await callOpenRouter({
    key: options.key,
    model,
    messages: tutorMessages(options.question, options.userAnswer, options.history),
    maxTokens: 800,
    deadlineMs: TUTOR_BUDGET_MS,
    baseUrl: options.baseUrl,
  });

  const { lines, nextAction } = parseTutor(content);
  return { lines, nextAction, model: usedModel };
}
