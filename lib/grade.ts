import type { Question } from "./questions";

export type Verdict = "correct" | "partial" | "incorrect";

export type Feedback = {
  verdict: Verdict;
  headline: string;
  reason: string;
  steps: string[];
  correctAnswer: string;
  source: string;
  mode: "ai" | "local";
  model?: string;
  elapsedMs?: number;
  /** True when the built-in exact check answered after a slow AI check. */
  builtIn?: boolean;
  /** True when the AI could not check a miss. It does not score. */
  unverified?: boolean;
};

const ARTICLES = /\b(a|an|the)\b/g;

/** Make an answer comparable: lower case, no accents, symbols spelled out. */
export function normalize(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[−–—]/g, "-")
    .replace(/π/g, "pi")
    .replace(/√/g, "sqrt")
    .replace(/×/g, "x")
    .replace(/÷/g, "/")
    .replace(/½/g, "1/2")
    .replace(/¼/g, "1/4")
    .replace(/¾/g, "3/4")
    .replace(/²/g, "2")
    .replace(/³/g, "3")
    .replace(/[()°]/g, " ")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[^a-z0-9+\-*/^.,%\s]/g, " ")
    .replace(ARTICLES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalize with every space removed. Catches "5 sqrt 2" vs "5sqrt2". */
function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

function setsOf(value: string): number[] | null {
  const cleaned = value
    .replace(/&/g, " ")
    .replace(/\band\b/g, " ")
    .replace(/[,+]/g, " ");
  if (!/^[\d\s]+$/.test(cleaned)) return null;
  const nums = cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0 && n < 10);
  if (nums.length === 0) return null;
  return [...new Set(nums)].sort((a, b) => a - b);
}

function numberValue(value: string): number | null {
  const v = value.replace(/,/g, "").trim();
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  const frac = /^(-?\d+)\s*\/\s*(\d+)$/.exec(v);
  if (frac) {
    const den = Number(frac[2]);
    if (den !== 0) return Number(frac[1]) / den;
  }
  return null;
}

/** True when the typed answer is right by a strict, local comparison. */
export function locallyCorrect(q: Question, userRaw: string): boolean {
  const user = normalize(userRaw);
  if (!user) return false;

  const targets = [q.answer, ...(q.accept ?? [])].map(normalize).filter(Boolean);
  if (targets.includes(user)) return true;
  if (targets.some((t) => squash(t) === squash(user))) return true;

  if (q.format === "choice" && q.letter) {
    const letter = q.letter.toLowerCase();
    if (user === letter) return true;
    const rest = normalize(user.replace(/^[a-z]\b/, ""));
    if (rest && targets.some((t) => squash(t) === squash(rest))) return true;
  }

  const userSet = setsOf(user);
  if (userSet) {
    for (const t of targets) {
      const targetSet = setsOf(t);
      if (targetSet && targetSet.length === userSet.length) {
        if (targetSet.every((n, i) => n === userSet[i])) return true;
      }
    }
  }

  if (targets.includes("all")) {
    if (["all", "all three", "all four", "all of them", "all of these"].includes(user)) {
      return true;
    }
    const count = optionCount(q);
    if (
      userSet &&
      count > 0 &&
      userSet.length === count &&
      userSet.every((n) => n >= 1 && n <= count)
    ) {
      return true;
    }
  }

  const u = numberValue(user);
  if (u !== null) {
    for (const t of targets) {
      const tv = numberValue(t);
      if (tv !== null && Math.abs(tv - u) <= Math.max(1e-9, Math.abs(tv) * 1e-9)) {
        return true;
      }
    }
  }

  return false;
}

/** Count numbered items like "1) ... 2) ..." in the prompt. */
function optionCount(q: Question): number {
  if (typeof q.prompt !== "string") return 0;
  const matches = q.prompt.match(/\b[1-9]\)/g);
  return matches ? matches.length : 0;
}

export function displayAnswer(q: Question): string {
  if (q.format === "choice" && q.letter) return `${q.letter}) ${q.answer}`;
  return q.answer;
}

export function localFeedback(q: Question, userAnswer: string): Feedback {
  const answer = displayAnswer(q);
  const correct = locallyCorrect(q, userAnswer);
  return {
    verdict: correct ? "correct" : "incorrect",
    headline: correct ? `Correct — ${answer}.` : `Not checked — the answer is ${answer}.`,
    reason: correct
      ? "Your wording matches the official answer."
      : `You typed "${userAnswer.trim()}". Only an exact match counts here.`,
    steps: q.steps,
    correctAnswer: answer,
    source: q.source,
    mode: "local",
    builtIn: true,
    unverified: !correct,
  };
}
