/**
 * One source of truth for the AI prompts and the reply parsing.
 * The browser uses this for Puter and Free.ai. The server uses it for OpenRouter.
 * Keep it plain JavaScript: public/app.js imports it directly.
 */

/** The AI check gets 3.2 seconds. A slower reply falls back to the built-in check. */
export const GRADE_LIMIT_MS = 3200;

export const GRADER_SYSTEM = `You are the answer checker inside "Toss-Up", a National Science Bowl practice app.

Return only one JSON object. No other text.
{"verdict": "correct" | "partial" | "incorrect", "reason": "max 160 characters"}

RULES
- The official answer is the only truth. Do not replace it.
- "correct": the student clearly means the official answer. Different words, spelling, capital letters, units, or a choice letter are fine. Accept equivalents such as 0.432 / 54/125 / 43.2%, K / potassium, pions / pi mesons.
- "partial": the official answer has more than one part (for example "1 and 3") and the student gave at least one correct part but not all of them.
- "incorrect": wrong idea, wrong value, reversed direction, none of the parts right, or an answer about something else.
- Do not credit a keyword with a wrong value.
- If a choice letter and choice text disagree, judge the text.
- "reason": for a miss, name the first wrong step in one short sentence. For a correct answer, use "".
- No preamble. No markdown. No extra keys.`;

export const TUTOR_SYSTEM = `You are the tutor inside "Toss-Up", a National Science Bowl practice app.

The student just missed this question. This is their walkthrough chat.
They are in middle or high school and have ADHD. Short shape, short lines.

RULES
- Answer only this question and the science behind it.
- On the first turn, walk through the question. On later turns, answer what they asked.
- Lead with the direct answer. No preamble.
- Max 5 lines. One idea per line. Each line is one short sentence.
- Plain words. If you need a hard word, explain it in six words or fewer.
- Matter-of-fact. Never write "oops", "good question", "unfortunately", "great".
- Do not repeat the full question back. They can see it.
- When they ask for an example, give one concrete example, not a list.
- When they say they still do not get it, use a smaller idea and one everyday comparison.
- End with one small action under 2 minutes.

Return only JSON:
{"lines": ["3 to 5 short lines"], "nextAction": "max 90 chars, verb first"}`;

/** The answer as the student should see it: choice items keep their letter. */
export function officialAnswer(question) {
  const text = typeof question?.answer === "string" ? question.answer : "";
  return question?.format === "choice" && question?.letter ? `${question.letter}) ${text}` : text;
}

/** The part of a question the model sees. Never the id or the source line. */
export function questionPayload(question, includeSteps = true) {
  return {
    level: question.level === "high" ? "High school" : "Middle school",
    subject: question.subject,
    format: question.format === "choice" ? "Multiple choice" : "Short answer",
    question: question.prompt,
    choices: Array.isArray(question.choices)
      ? question.choices.map((choice, i) => `${"WXYZ"[i] ?? "?"}) ${choice}`)
      : undefined,
    officialAnswer: officialAnswer(question),
    alsoAccept: question.accept ?? [],
    ...(includeSteps ? { referenceWalkthrough: question.steps } : {}),
  };
}

export function graderMessages(question, studentAnswer) {
  return [
    { role: "system", content: GRADER_SYSTEM },
    {
      role: "user",
      content: JSON.stringify({
        ...questionPayload(question, false),
        studentAnswer,
      }),
    },
  ];
}

/** Chat turns, with the opening walkthrough request when the student has not typed yet. */
export function tutorMessages(question, studentAnswer, history = []) {
  const turns = Array.isArray(history) && history.length
    ? history
    : [{ role: "user", content: "Walk me through this one. Start at the first step." }];

  return [
    { role: "system", content: TUTOR_SYSTEM },
    {
      role: "user",
      content: JSON.stringify({
        ...questionPayload(question, true),
        studentWrongAnswer: studentAnswer,
      }),
    },
    ...turns.map((turn) => ({
      role: turn.role === "assistant" ? "assistant" : "user",
      content: cleanText(turn.content, 1200),
    })),
  ];
}

function stripFence(text) {
  return String(text ?? "")
    .trim()
    .replace(/^```[a-z0-9_-]*\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/^json\s*(?=\{)/i, "")
    .trim();
}

export function extractJson(text) {
  const cleaned = stripFence(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("The model did not return JSON.");
  }
}

export function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Accept an array, or a newline or numbered string, as a short list. */
function shortList(value, maxItems, maxChars) {
  const parts = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/\n+|(?:^|\s)\d+[.)]\s+/g)
      : [];
  return parts
    .map((part) => cleanText(part, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

export function parseGrade(content) {
  const raw = extractJson(content);
  const verdictRaw = typeof raw?.verdict === "string" ? raw.verdict.trim().toLowerCase() : "";
  const verdict =
    verdictRaw === "correct" || verdictRaw === "partial" || verdictRaw === "incorrect"
      ? verdictRaw
      : null;
  if (!verdict) throw new Error("The model reply was not in the expected shape.");
  return { verdict, reason: cleanText(raw.reason, 200) };
}

function decodeQuoted(raw) {
  try {
    const value = JSON.parse(`"${raw}"`);
    return typeof value === "string" ? value : "";
  } catch {
    return raw.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\");
  }
}

/** Pull lines out of a JSON reply that was cut off or has one small error. */
function salvageTutorJson(text) {
  const lines = [];
  const start = /"lines"\s*:\s*\[/i.exec(text);
  if (start) {
    const rest = text.slice(start.index + start[0].length);
    const nextKey = /"nextAction"\s*:/i.exec(rest);
    const body = nextKey ? rest.slice(0, nextKey.index) : rest;
    const stringRe = /"((?:\\.|[^"\\])*)"/g;
    let match;
    while ((match = stringRe.exec(body)) && lines.length < 5) {
      const line = cleanText(decodeQuoted(match[1]), 300);
      if (line) lines.push(line);
    }
  }

  let nextAction = "";
  const action = /"nextAction"\s*:\s*"((?:\\.|[^"\\])*)"/i.exec(text);
  if (action) nextAction = cleanText(decodeQuoted(action[1]), 120);
  return { lines, nextAction };
}

export function parseTutor(content) {
  let lines = [];
  let nextAction = "";
  const text = stripFence(content);

  try {
    let raw = extractJson(text);
    if (typeof raw === "string") raw = extractJson(raw);
    if (raw && typeof raw === "object") {
      lines = shortList(raw.lines, 5, 300);
      nextAction = cleanText(raw.nextAction, 120);
    }
  } catch {
    /* Some fast models cut off the JSON or wrap it badly. */
  }

  if (!lines.length) {
    const salvaged = salvageTutorJson(text);
    lines = salvaged.lines;
    nextAction = nextAction || salvaged.nextAction;
  }

  if (!lines.length) {
    // Some fast models answer with plain sentences. Keep them, one per line.
    const plain = text.replace(/[`*#]/g, "").replace(/^json\b\s*/i, "").trim();
    if (!/^[{\[]/.test(plain) && !/"lines"\s*:/i.test(plain)) {
      const parts = plain
        .split(/\n+/)
        .flatMap((line) => line.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/))
        .map((part) => cleanText(part, 300))
        .filter(Boolean);

      // A last line like "Next: ..." is the small action, not a step.
      const last = parts[parts.length - 1] ?? "";
      const action = /^(?:next|try|now)\s*:\s*/i.exec(last);
      if (action && parts.length > 1) {
        nextAction = cleanText(last.slice(action[0].length), 120);
        parts.pop();
      }
      lines = parts.slice(0, 5);
    }
  }

  // Never show raw JSON or code as a chat line.
  lines = lines.filter((line) => !/^\s*(?:json\s*)?[{\[]/.test(line));
  if (!lines.length) throw new Error("The model reply was not in the expected shape.");
  return { lines, nextAction };
}

export function verdictHeadline(verdict, answer) {
  if (verdict === "correct") return `Correct — ${answer}.`;
  if (verdict === "partial") return `Partly right. The answer is ${answer}.`;
  return `Not yet. The answer is ${answer}.`;
}
