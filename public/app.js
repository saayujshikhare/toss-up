import {
  GRADE_LIMIT_MS,
  graderMessages,
  officialAnswer,
  parseGrade,
  parseTutor,
  tutorMessages,
  verdictHeadline,
} from "./ai-core.js";

const $ = (sel, root = document) => root.querySelector(sel);

const PREF_KEY = "tossup.prefs.v1";
const STATS_KEY = "tossup.stats.v1";
const RUNS_KEY = "tossup.runs.v1";

const PUTER_SDK_URL = "https://js.puter.com/v2/";
const PUTER_MODEL = "google/gemini-3.8-flash";

/** Free.ai runs in the browser and needs no account. */
const FREEAI_CHAT_URL = "https://api.free.ai/v1/chat/";
const FREEAI_MODEL = "auto-fast";
const FREEAI_TUTOR_MS = 12_000;

/** The AI check ran past the 3.2 s limit. Only this opens the built-in check. */
class AiTimeoutError extends Error {
  constructor(who, ms) {
    super(`${who} took longer than ${(ms / 1000).toFixed(1)} seconds.`);
    this.name = "AiTimeoutError";
  }
}

const SUBJECT_COLORS = {
  Math: "#1f5fa8",
  Physics: "#6b4fa0",
  Chemistry: "#1c7a76",
  Biology: "#2f7a3f",
  "Earth & Space": "#a5641a",
  Energy: "#b0502c",
  "Physical Science": "#57666a",
  "Life Science": "#2f7a3f",
};

const LEVEL_LABEL = { middle: "Middle school", high: "High school" };
const STARTERS = ["Why is that the answer?", "Give me a simpler example", "I still don't get it"];

const app = {
  config: { aiReady: false, model: "", questions: 0 },
  bank: [],
  prefs: readJson(PREF_KEY, {
    key: "",
    model: "",
    puter: false,
    puterModel: "",
    freeaiKey: "",
    freeaiModel: "",
  }),
  setup: { level: "middle", subjects: new Set(), length: 10, kind: "mixed" },
  round: null,
  current: null,
  chat: { messages: [], busy: false, started: false },
  solutions: new Map(),
  busy: false,
  /** "unknown" until Puter confirms the session. "off" means use the backup. */
  puterSession: "unknown",
  /** "unknown" until Free.ai answers. "off" means use the next provider. */
  freeaiSession: "unknown",
};

/* ---------------------------------------------------------------- helpers */

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? { ...fallback, ...value } : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode: keep going */
  }
}

function readRuns() {
  try {
    const raw = localStorage.getItem(RUNS_KEY);
    const value = raw ? JSON.parse(raw) : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function saveRun(run) {
  const runs = readRuns();
  runs.unshift(run);
  try {
    localStorage.setItem(RUNS_KEY, JSON.stringify(runs));
    return true;
  } catch {
    // Storage is full. Keep the newer half and try once more.
    runs.splice(Math.ceil(runs.length / 2));
    try {
      localStorage.setItem(RUNS_KEY, JSON.stringify(runs));
      return true;
    } catch {
      return false;
    }
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function lettersFor(choices = []) {
  return choices.map((_, i) => "WXYZ"[i] ?? "?");
}

function shortModel(model = "") {
  if (/^free\.ai/i.test(model)) return model;
  return model.split("/").pop().replace(":free", "").replace(/-/g, " ");
}

function formatScore(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatSeconds(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  return `${(ms / 1000).toFixed(1)} s`;
}

function chatAnswer() {
  const raw = app.round?.results[app.round.index]?.answer ?? "";
  return raw === "(revealed)" ? "" : raw;
}

/** True when Puter should take the next check. */
function puterOn() {
  return app.prefs.puter && app.puterSession !== "off";
}

/** Free.ai needs no key and no sign-in. It is the zero-setup check. */
function freeaiOn() {
  return app.freeaiSession !== "off";
}

function freeaiKey() {
  return (app.prefs.freeaiKey || "").trim();
}

function freeaiModel() {
  return (app.prefs.freeaiModel || "").trim() || FREEAI_MODEL;
}

/** Puter first, then Free.ai, then a key. Each one is free. */
function aiProvider() {
  if (puterOn()) return "puter";
  if (freeaiOn()) return "freeai";
  if (app.prefs.key || app.config.aiReady) return "openrouter";
  return "local";
}

function aiAvailable() {
  return aiProvider() !== "local";
}

function apiKeyField() {
  return app.prefs.key ? { apiKey: app.prefs.key } : {};
}

function modelField() {
  return app.prefs.model ? { model: app.prefs.model } : {};
}

function puterModel() {
  return (app.prefs.puterModel || "").trim() || PUTER_MODEL;
}

let puterLoad = null;

/** Load the Puter SDK once, and only when it is needed. */
function loadPuter() {
  if (window.puter?.ai?.chat) return Promise.resolve(window.puter);
  if (puterLoad) return puterLoad;

  puterLoad = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PUTER_SDK_URL;
    script.async = true;
    script.onload = () => {
      if (window.puter?.ai?.chat) resolve(window.puter);
      else {
        puterLoad = null;
        reject(new Error("Puter loaded but did not start."));
      }
    };
    script.onerror = () => {
      puterLoad = null;
      reject(new Error("Puter did not load. Check the internet connection."));
    };
    document.head.append(script);
  });

  return puterLoad;
}

/** One Puter chat call, with a hard time limit. */
async function puterChat(messages, maxTokens, timeoutMs) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = window.setTimeout(() => reject(new AiTimeoutError("Puter", timeoutMs)), timeoutMs);
  });

  try {
    const puter = await Promise.race([loadPuter(), timeout]);
    const reply = await Promise.race([
      puter.ai.chat(messages, {
        model: puterModel(),
        max_tokens: maxTokens,
        normalize: true,
      }),
      timeout,
    ]);
    const content = typeof reply === "string" ? reply : reply?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("Puter sent an empty reply.");
    }
    return content;
  } finally {
    window.clearTimeout(timer);
  }
}

/** One Free.ai chat call. It runs in the browser and needs no account. */
async function freeaiChat(messages, maxTokens, timeoutMs) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const key = freeaiKey();

  try {
    const res = await fetch(FREEAI_CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: freeaiModel(),
        messages,
        temperature: 0.2,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 402) throw new Error("Free.ai is out of free tokens for now.");
      if (res.status === 429) throw new Error("Free.ai reached its free limit. Try again later.");
      if (res.status === 401 || res.status === 403) throw new Error("Free.ai refused the key.");
      const detail =
        typeof data?.error?.message === "string" ? data.error.message : `Free.ai error ${res.status}.`;
      throw new Error(detail.slice(0, 160));
    }

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("Free.ai sent an empty reply.");
    }
    return content;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new AiTimeoutError("Free.ai", timeoutMs);
    }
    if (err instanceof TypeError) {
      throw new Error("Free.ai could not be reached. Check the internet connection.");
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

/** The answer and steps, kept in the page so the browser can check the answer itself. */
function loadSolution(question) {
  const cached = app.solutions.get(question.id);
  if (cached) return Promise.resolve(cached);

  return fetch(`/api/solution?id=${encodeURIComponent(question.id)}`).then(async (res) => {
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? "Could not load the answer.");
    const solution = { ...question, ...data };
    app.solutions.set(question.id, solution);
    return solution;
  });
}

/** Load the answer, but not past the AI check deadline. */
async function loadSolutionBefore(question, deadline, who) {
  const left = deadline - performance.now();
  if (left <= 0) throw new AiTimeoutError(who, GRADE_LIMIT_MS);

  let timer = 0;
  try {
    return await Promise.race([
      loadSolution(question),
      new Promise((_, reject) => {
        timer = window.setTimeout(
          () => reject(new AiTimeoutError(who, GRADE_LIMIT_MS)),
          left,
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function gradeWithPuter(question, answer) {
  const startedAt = performance.now();
  const deadline = startedAt + GRADE_LIMIT_MS;

  try {
    const solution = await loadSolutionBefore(question, deadline, "Puter");
    const left = deadline - performance.now();
    if (left <= 0) throw new AiTimeoutError("Puter", GRADE_LIMIT_MS);
    const content = await puterChat(graderMessages(solution, answer), 160, left);
    const grade = parseGrade(content);
    const correct = officialAnswer(solution);
    app.puterSession = "on";

    return {
      verdict: grade.verdict,
      headline: verdictHeadline(grade.verdict, correct),
      reason: grade.reason,
      steps: solution.steps,
      correctAnswer: correct,
      source: solution.source,
      mode: "ai",
      model: puterModel(),
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);

    // Turn Puter off only when another AI provider can take over.
    if (nextProviderNote("puter")) {
      app.puterSession = "off";
      renderAiStatus();
    }

    if (err instanceof AiTimeoutError || performance.now() - startedAt >= GRADE_LIMIT_MS) {
      return localCheck(question, answer, startedAt);
    }
    throw gradeError(why, "puter");
  }
}

/** What the next check will use after a provider fails. */
function nextProviderNote(from) {
  if (from !== "freeai" && freeaiOn()) return "The next check uses Free.ai.";
  if (app.prefs.key) return "The next check uses your saved key.";
  if (app.config.aiReady) return "The next check uses the server key.";
  return "";
}

function gradeError(why, from) {
  const next = nextProviderNote(from);
  return new Error(next ? `${why} ${next}` : why);
}

async function gradeWithFreeai(question, answer) {
  const startedAt = performance.now();
  const deadline = startedAt + GRADE_LIMIT_MS;

  try {
    const solution = await loadSolutionBefore(question, deadline, "Free.ai");
    const left = deadline - performance.now();
    if (left <= 0) throw new AiTimeoutError("Free.ai", GRADE_LIMIT_MS);
    const content = await freeaiChat(graderMessages(solution, answer), 160, left);
    const grade = parseGrade(content);
    const correct = officialAnswer(solution);
    app.freeaiSession = "on";

    return {
      verdict: grade.verdict,
      headline: verdictHeadline(grade.verdict, correct),
      reason: grade.reason,
      steps: solution.steps,
      correctAnswer: correct,
      source: solution.source,
      mode: "ai",
      model: `Free.ai ${freeaiModel()}`,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);

    // Turn Free.ai off only when another AI provider can take over.
    if (nextProviderNote("freeai")) {
      app.freeaiSession = "off";
      renderAiStatus();
    }

    if (err instanceof AiTimeoutError || performance.now() - startedAt >= GRADE_LIMIT_MS) {
      return localCheck(question, answer, startedAt);
    }
    throw gradeError(why, "freeai");
  }
}

/** The exact check on the server. It runs only after the AI check takes over 3.2 seconds. */
async function localCheck(question, answer, startedAt) {
  const res = await fetch("/api/grade", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: question.id, answer, localOnly: true }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "The check failed.");

  return {
    ...data,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

async function gradeAnswer(question, answer) {
  const provider = aiProvider();
  if (provider === "puter") return gradeWithPuter(question, answer);
  if (provider === "freeai") return gradeWithFreeai(question, answer);

  const res = await fetch("/api/grade", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: question.id,
      answer,
      ...apiKeyField(),
      ...modelField(),
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "The check failed.");
  return data;
}

async function tutorReply(question, answer, history) {
  const provider = aiProvider();

  if (provider === "puter") {
    const solution = await loadSolution(question);
    const content = await puterChat(tutorMessages(solution, answer, history), 800, 12_000);
    return parseTutor(content);
  }

  if (provider === "freeai") {
    const solution = await loadSolution(question);
    try {
      const content = await freeaiChat(tutorMessages(solution, answer, history), 800, FREEAI_TUTOR_MS);
      return parseTutor(content);
    } catch (err) {
      if (nextProviderNote("freeai")) {
        app.freeaiSession = "off";
        renderAiStatus();
      }
      throw err;
    }
  }

  const res = await fetch("/api/talk", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: question.id,
      answer,
      history,
      walkthrough: history.length === 0,
      ...apiKeyField(),
      ...modelField(),
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "The tutor did not answer.");
  return data;
}

async function connectPuter() {
  const button = $("#connect-puter");
  button.disabled = true;
  button.textContent = "Connecting…";

  try {
    const puter = await loadPuter();
    if (!puter.auth?.isSignedIn?.()) {
      const result = await puter.auth.signIn();
      if (!result || result.success === false) throw new Error("Puter sign-in did not finish.");
    }
    app.prefs.puter = true;
    app.puterSession = "on";
    writeJson(PREF_KEY, app.prefs);
    renderAiStatus();
    renderSettings();
    toast("Puter is connected. AI checks are on.");
  } catch (err) {
    toast(err instanceof Error ? err.message : "Puter did not connect.");
  } finally {
    button.disabled = false;
    button.textContent = "Connect Puter";
  }
}

async function disconnectPuter() {
  app.prefs.puter = false;
  app.puterSession = "off";
  writeJson(PREF_KEY, app.prefs);
  try {
    await window.puter?.auth?.signOut?.();
  } catch {
    /* the session is already gone */
  }
  renderAiStatus();
  renderSettings();
  toast("Puter is disconnected.");
}

/** Find the saved Puter session after a reload. Keep the setting when it fails. */
async function restorePuter() {
  if (!app.prefs.puter) return;

  try {
    const puter = await loadPuter();
    if (puter.auth?.isSignedIn?.()) {
      app.puterSession = "on";
      return;
    }

    // The SDK can confirm a saved session a moment after it loads.
    await new Promise((resolve) => window.setTimeout(resolve, 1200));
    if (puter.auth?.isSignedIn?.()) {
      app.puterSession = "on";
      return;
    }

    app.puterSession = "off";
    renderAiStatus();
    toast("The Puter session ended. Connect again in Settings.", 4000);
  } catch (err) {
    app.puterSession = "off";
    renderAiStatus();
    toast(err instanceof Error ? err.message : "Puter did not load.", 4000);
  }
}

let toastTimer = null;
function toast(message, ms = 2600) {
  const node = $("#toast");
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, ms);
}

/* ------------------------------------------------------------------- boot */

async function boot() {
  bindEvents();
  renderChips();

  try {
    const [configRes, questionsRes] = await Promise.all([
      fetch("/api/config"),
      fetch("/api/questions"),
    ]);
    if (!configRes.ok || !questionsRes.ok) throw new Error("The server did not answer.");
    app.config = await configRes.json();
    const data = await questionsRes.json();
    app.bank = Array.isArray(data.questions) ? data.questions : [];
  } catch {
    $("#ai-status").className = "status-line is-off";
    $("#ai-status").textContent = "Cannot reach the server. Start it, then reload this page.";
    $("#start-round").disabled = true;
    return;
  }

  if (!app.bank.length) {
    $("#ai-status").className = "status-line is-off";
    $("#ai-status").textContent = "No questions loaded. Check the server log.";
    $("#start-round").disabled = true;
    return;
  }

  if (!app.prefs.model) app.prefs.model = app.config.model || "";
  renderChips();
  renderAiStatus();
  renderLifetime();
  renderHistory();
  restorePuter();
}

/* ------------------------------------------------------------------- home */

function renderAiStatus() {
  const node = $("#ai-status");
  node.replaceChildren();
  node.className = "status-line";
  const provider = aiProvider();
  let message = "";

  if (provider === "puter") {
    node.classList.add("is-on");
    message = "AI grading is on. Puter is connected. This app sets no daily limit. ";
  } else if (provider === "freeai") {
    node.classList.add("is-on");
    message = app.prefs.puter
      ? "Puter is off for now. AI grading uses Free.ai for now. "
      : freeaiKey()
        ? "AI grading is on. Free.ai uses your saved key. "
        : "AI grading is on. Free.ai needs no key. Its daily free pool is small. ";
  } else if (app.prefs.puter) {
    node.classList.add(provider === "openrouter" ? "is-on" : "is-off");
    message =
      provider === "openrouter"
        ? "Puter is off for now and Free.ai is off. AI grading uses your key for now. "
        : "Puter is off for now and Free.ai is off. ";
  } else if (provider === "openrouter") {
    node.classList.add("is-on");
    message = app.prefs.key
      ? "AI grading is on. Your key is saved in this browser. "
      : "AI grading is on. The server has a key. ";
  } else {
    node.classList.add("is-off");
    message = "AI grading is off. ";
  }

  node.append(document.createTextNode(message));
  const button = el("button", "link-btn", provider === "local" ? "Set up AI" : "Change settings");
  button.type = "button";
  button.addEventListener("click", openSettings);
  node.append(button);
}

function renderLifetime() {
  const stats = readJson(STATS_KEY, { rounds: 0, answered: 0, bestPct: 0 });
  const node = $("#lifetime");
  if (!stats.rounds) {
    node.textContent = "No rounds yet. A 10-question round takes about 6 minutes.";
    return;
  }
  node.textContent = `${stats.rounds} ${stats.rounds === 1 ? "round" : "rounds"} played · best ${Math.round(
    stats.bestPct,
  )}% · ${stats.answered} questions answered`;
}

function formatRunWhen(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Saved run";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function runModeLabel(run) {
  const level = run.level === "both" ? "Middle and high school" : LEVEL_LABEL[run.level] ?? "";
  if (run.mode === "drill") {
    const subjects = Array.isArray(run.subjects) && run.subjects.length ? run.subjects.join(", ") : "Subjects";
    return `Subject drill · ${subjects}`;
  }
  const kind = run.kind === "bonus" ? "Bonus round" : run.kind === "tossup" ? "Toss-up round" : "Mixed round";
  return level ? `${kind} · ${level}` : kind;
}

function renderHistory() {
  const runs = readRuns();
  const section = $("#history");
  const list = $("#run-list");
  list.replaceChildren();
  section.hidden = runs.length === 0;
  if (!runs.length) return;
  $("#history-title").textContent = `Saved runs (${runs.length})`;

  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    const item = el("li", "run-item");
    const details = el("details", "run-details");
    const summary = el("summary", "run-summary");
    summary.append(el("span", "run-date", formatRunWhen(run.at)));
    summary.append(el("span", "run-mode", runModeLabel(run)));
    const total = typeof run.total === "number" ? run.total : 0;
    const score = typeof run.score === "number" ? run.score : 0;
    summary.append(
      el("span", "run-score", total ? `${formatScore(score)}/${total} · ${run.pct}%` : "Not checked"),
    );
    details.append(summary);

    const body = el("div", "run-body");
    const missedSubjects = Array.isArray(run.missedSubjects) ? run.missedSubjects : [];
    if (missedSubjects.length) {
      body.append(el("p", "run-missed", `Subjects to drill: ${missedSubjects.join(", ")}`));
    }
    const results = Array.isArray(run.results) ? run.results : [];
    if (results.length) {
      const resultList = el("ul", "run-results");
      for (const r of results) {
        if (!r || typeof r !== "object") continue;
        const row = el("li", "run-result");
        const verdict = r.unverified
          ? "Not checked"
          : r.verdict === "correct"
            ? "Correct"
            : r.verdict === "partial"
              ? "Partly right"
              : "Missed";
        row.append(el("p", "run-q", `${verdict} · ${r.prompt ?? ""}`));
        const yourAnswer = r.answer && r.answer !== "(revealed)" ? r.answer : "(not typed)";
        row.append(el("p", "run-a", `Your answer: ${yourAnswer} · Answer: ${r.correctAnswer ?? ""}`));
        resultList.append(row);
      }
      body.append(resultList);
    } else {
      body.append(el("p", "run-missed", "No answers were saved for this run."));
    }
    details.append(body);
    item.append(details);
    list.append(item);
  }
}

function subjectsForLevel(level) {
  const pool = level === "both" ? app.bank : app.bank.filter((q) => q.level === level);
  return [...new Set(pool.map((q) => q.subject))].sort();
}

function renderChips() {
  const wrap = $("#subject-chips");
  wrap.replaceChildren();
  const subjects = subjectsForLevel(app.setup.level);

  if (!app.setup.subjects.size) app.setup.subjects = new Set(subjects);

  for (const subject of subjects) {
    const chip = el("button", "chip", subject);
    chip.type = "button";
    chip.dataset.subject = subject;
    chip.style.setProperty("--chip", SUBJECT_COLORS[subject] ?? "#1f6b4a");
    const on = app.setup.subjects.has(subject);
    chip.classList.toggle("is-on", on);
    chip.setAttribute("aria-pressed", String(on));
    chip.addEventListener("click", () => {
      if (app.setup.subjects.has(subject)) {
        if (app.setup.subjects.size === 1) {
          toast("Keep at least one subject on.");
          return;
        }
        app.setup.subjects.delete(subject);
      } else {
        app.setup.subjects.add(subject);
      }
      renderChips();
    });
    wrap.append(chip);
  }
}

/* ------------------------------------------------------------------ round */

function startRound(options = {}) {
  const level = options.level ?? app.setup.level;
  const subjects = new Set(options.subjects ?? app.setup.subjects);
  const kind = options.kind ?? app.setup.kind;
  const length = options.length ?? app.setup.length;

  let pool = app.bank.filter((q) => level === "both" || q.level === level);
  pool = pool.filter((q) => subjects.has(q.subject));
  if (kind === "tossup" || kind === "bonus") {
    pool = pool.filter((q) => (q.kind ?? "tossup") === kind);
  }

  if (!pool.length) {
    toast("No questions match these filters.");
    return;
  }

  const queue = shuffle(pool).slice(0, Math.min(length, pool.length));

  app.round = {
    queue,
    index: 0,
    results: {},
    saved: false,
    meta: {
      level,
      subjects: [...subjects].sort(),
      kind,
      mode: options.mode ?? "round",
    },
  };
  app.chat = { messages: [], busy: false, started: false };

  showScreen("quiz");
  renderQuestion();
}

function drillSubjects(subjects) {
  if (!app.round || !subjects.length) return;
  const meta = app.round.meta ?? { level: app.setup.level, kind: app.setup.kind };
  startRound({
    subjects: new Set(subjects),
    level: meta.level,
    kind: meta.kind,
    mode: "drill",
  });
}

function showScreen(name) {
  $("#screen-home").hidden = name !== "home";
  $("#screen-quiz").hidden = name !== "quiz";
  $("#screen-summary").hidden = name !== "summary";
  $("#hud").hidden = name !== "quiz";
  window.scrollTo({ top: 0, behavior: "auto" });
}

function renderDots() {
  const wrap = $("#dots");
  wrap.replaceChildren();
  if (!app.round) return;
  app.round.queue.forEach((_, i) => {
    const dot = el("span", "dot");
    if (app.round.results[i]) dot.classList.add("is-done");
    if (i === app.round.index) dot.classList.add("is-now");
    wrap.append(dot);
  });
}

function renderHud() {
  if (!app.round) return;
  const results = Object.values(app.round.results).filter((r) => !r.unverified);
  const score = results.reduce(
    (sum, r) => sum + (r.verdict === "correct" ? 1 : r.verdict === "partial" ? 0.5 : 0),
    0,
  );
  let streak = 0;
  for (const r of results) streak = r.verdict === "correct" ? streak + 1 : 0;
  $("#hud-score").textContent = `${formatScore(score)} / ${results.length}`;
  $("#hud-streak").textContent = String(streak);
}

function renderQuestion() {
  const q = app.round.queue[app.round.index];
  app.current = q;
  app.chat = { messages: [], busy: false, started: false };

  $("#result").hidden = true;
  $("#result").replaceChildren();
  $("#chat").hidden = true;
  $("#chat-log").replaceChildren();
  $("#chat-starters").replaceChildren();
  $("#chat-input").disabled = false;
  $("#chat-send").disabled = false;
  $("#chat-input").value = "";
  $("#hint-box").hidden = true;
  $("#hint-box").textContent = "";
  $("#hint-btn").disabled = false;
  $("#reveal-btn").disabled = false;

  const total = app.round.queue.length;
  $("#q-counter").textContent = `Question ${app.round.index + 1} of ${total}`;
  renderDots();

  const subject = $("#q-subject");
  subject.textContent = q.subject;
  subject.style.setProperty("--chip", SUBJECT_COLORS[q.subject] ?? "#1f6b4a");
  $("#q-level").textContent = LEVEL_LABEL[q.level];
  $("#q-kind").hidden = q.kind !== "bonus";
  $("#q-format").textContent = q.format === "choice" ? "Multiple choice" : "Short answer";
  $("#q-prompt").textContent = q.prompt;

  const choices = $("#q-choices");
  choices.replaceChildren();
  if (q.format === "choice" && Array.isArray(q.choices)) {
    const letters = lettersFor(q.choices);
    q.choices.forEach((choice, i) => {
      const item = el("li");
      item.append(el("span", "choice-letter", letters[i]));
      item.append(el("span", "", choice));
      choices.append(item);
    });
    choices.hidden = false;
  } else {
    choices.hidden = true;
  }
  $("#choice-note").hidden = choices.hidden;

  const input = $("#answer-input");
  input.value = "";
  input.disabled = false;
  input.placeholder = q.format === "choice" ? "Type the letter or the choice" : "Type your answer";
  $("#check-btn").disabled = false;
  $("#check-btn").textContent = "Check";

  renderHud();
  window.setTimeout(() => input.focus(), 60);
}

async function submitAnswer(event) {
  event.preventDefault();
  if (app.busy || !app.current) return;

  const input = $("#answer-input");
  const answer = input.value.trim();
  if (!answer) {
    toast("Type an answer first.");
    input.focus();
    return;
  }

  setChecking(true);

  const round = app.round;
  const question = app.current;

  try {
    const data = await gradeAnswer(question, answer);
    if (app.round !== round || app.current !== question) {
      setChecking(false);
      return;
    }
    finishQuestion(data, answer);
  } catch (err) {
    if (app.round !== round || app.current !== question) return;
    setChecking(false);
    toast(err instanceof Error ? err.message : "The check failed.");
  }
}

function setChecking(checking) {
  app.busy = checking;
  $("#answer-input").disabled = checking;
  $("#quit-round").disabled = checking;
  const button = $("#check-btn");
  button.disabled = checking;
  button.textContent = checking ? "Checking…" : "Check";
}

function finishQuestion(feedback, answer) {
  setChecking(false);

  const input = $("#answer-input");
  const button = $("#check-btn");
  input.disabled = true;
  button.disabled = true;
  button.textContent = "Checked";

  app.round.results[app.round.index] = {
    verdict: feedback.verdict,
    answer,
    correctAnswer: feedback.correctAnswer,
    question: app.current,
    unverified: feedback.unverified === true,
  };

  $("#hint-btn").disabled = true;
  $("#reveal-btn").disabled = true;
  $("#hint-box").hidden = true;

  renderResult(feedback);
  renderHud();
  renderDots();

  const result = $("#result");
  result.scrollIntoView({ behavior: "smooth", block: "nearest" });
  result.focus({ preventScroll: true });
}

function renderResult(feedback) {
  const box = $("#result");
  box.replaceChildren();
  box.hidden = false;
  box.tabIndex = -1;
  box.className = "result";
  const unchecked = feedback.unverified === true;
  if (feedback.verdict === "correct") box.classList.add("is-right");
  else if (feedback.verdict === "partial" || unchecked) box.classList.add("is-partial");
  else box.classList.add("is-wrong");

  const row = el("div", "verdict-row");
  row.append(
    el(
      "span",
      "verdict-badge",
      unchecked
        ? "Not checked"
        : feedback.verdict === "correct"
          ? "Correct"
          : feedback.verdict === "partial"
            ? "Partly right"
            : "Not yet",
    ),
  );
  const isAi = feedback.mode === "ai";
  const time = formatSeconds(feedback.elapsedMs);
  if (feedback.builtIn === true) {
    box.append(el("span", "builtin-banner", "Built-in"));
  } else if (isAi) {
    const mode = `Checked by ${shortModel(feedback.model)}`;
    row.append(el("span", "verdict-mode", time ? `${mode} · ${time}` : mode));
  }
  box.append(row);

  box.append(el("h2", "verdict-headline", feedback.headline));
  if (feedback.reason && feedback.verdict !== "correct") {
    box.append(el("p", "verdict-reason", feedback.reason));
  }

  if (feedback.source) box.append(el("p", "source", feedback.source));

  const actions = el("div", "result-actions");
  const isLast = app.round.index >= app.round.queue.length - 1;
  const next = el("button", "btn btn-primary", isLast ? "See results" : "Next question");
  next.type = "button";
  next.addEventListener("click", nextQuestion);
  actions.append(next);

  box.append(actions);

  if (feedback.verdict !== "correct") renderChat(feedback);
}

function nextQuestion() {
  if (!app.round) return;
  if (app.round.index >= app.round.queue.length - 1) {
    finishRound();
    return;
  }
  app.round.index += 1;
  renderQuestion();
}

async function hint() {
  if (!app.current) return;
  try {
    const res = await fetch(`/api/hint?id=${encodeURIComponent(app.current.id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? "No hint.");
    const box = $("#hint-box");
    box.textContent = `First move: ${data.hint}`;
    box.hidden = false;
  } catch {
    toast("No hint for this one.");
  }
}

async function reveal() {
  if (!app.current || app.busy) return;
  try {
    const res = await fetch(`/api/reveal?id=${encodeURIComponent(app.current.id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? "Could not load the answer.");
    finishQuestion(
      {
        verdict: "incorrect",
        headline: `The answer is ${data.answer}.`,
        reason: "You asked to see it. Read the steps once, then say them in your own words.",
        steps: data.steps,
        correctAnswer: data.answer,
        source: data.source,
        mode: "local",
      },
      "(revealed)",
    );
  } catch (err) {
    toast(err instanceof Error ? err.message : "Could not load the answer.");
  }
}

/* ------------------------------------------------------------------- chat */

function renderChat(feedback) {
  const panel = $("#chat");
  panel.hidden = false;
  $("#chat-log").replaceChildren();
  $("#chat-starters").replaceChildren();

  const available = aiAvailable();
  $("#chat-off").hidden = available;
  $("#chat-input").disabled = !available;
  $("#chat-send").disabled = !available;
  $("#chat-input").placeholder = available ? "Why does that work?" : "Set up AI in Settings to chat";

  if (available) {
    for (const starter of STARTERS) {
      const button = el("button", "starter", starter);
      button.type = "button";
      button.addEventListener("click", () => sendChat(starter));
      $("#chat-starters").append(button);
    }

    if (feedback && feedback.verdict === "partial") {
      $("#chat-input").placeholder = "Which part did I miss?";
    }
  }

  startWalkthrough(feedback);
}

/** Open every miss with a short walkthrough inside the chat. */
async function startWalkthrough(feedback) {
  if (!feedback || feedback.verdict === "correct" || app.chat.started) return;
  app.chat.started = true;

  if (!aiAvailable()) {
    appendBuiltInWalkthrough(feedback, "");
    return;
  }

  const chat = app.chat;
  const question = app.current;
  const questionId = question.id;
  const input = $("#chat-input");
  const send = $("#chat-send");
  app.chat.busy = true;
  input.disabled = true;
  send.disabled = true;

  const thinking = el("div", "msg msg-thinking", "Thinking");
  $("#chat-log").append(thinking);

  try {
    const reply = await tutorReply(question, chatAnswer(), []);

    if (app.chat !== chat || app.current?.id !== questionId) return;
    thinking.remove();
    const content = reply.lines.join(" ");
    app.chat.messages.push({ role: "assistant", content });
    appendMessage("assistant", content, reply, false);
  } catch {
    if (app.chat !== chat) return;
    thinking.remove();
    appendBuiltInWalkthrough(feedback, "The tutor is busy. This is the built-in walkthrough. Ask again in a moment.");
  } finally {
    if (app.chat !== chat) return;
    app.chat.busy = false;
    input.disabled = false;
    send.disabled = false;
    syncChatAvailability();
    if (aiAvailable()) input.focus({ preventScroll: true });
  }
}

/** Disable the chat when no AI provider is left. */
function syncChatAvailability() {
  const available = aiAvailable();
  $("#chat-off").hidden = available;
  $("#chat-input").disabled = !available;
  $("#chat-send").disabled = !available;
  if (!available) {
    $("#chat-input").placeholder = "Set up AI in Settings to chat";
    $("#chat-starters").replaceChildren();
  }
}

function appendBuiltInWalkthrough(feedback, note) {
  const lines = Array.isArray(feedback.steps) ? feedback.steps : [];
  if (lines.length) {
    appendMessage("assistant", "", {
      lines,
      nextAction: "Read step 1 again, then say it in your own words.",
    }, false);
  } else {
    appendMessage("assistant", feedback.reason || "The walkthrough is not ready. Try again.", null, false);
  }
  if (note) appendMessage("assistant", note, null, false);
}

function appendMessage(role, content, extra, scroll = true) {
  const log = $("#chat-log");
  const kind = role === "assistant" ? "ai" : role;
  const bubble = el("div", `msg msg-${kind}`);

  if (role === "assistant" && Array.isArray(extra?.lines)) {
    const list = el("ul");
    for (const line of extra.lines) list.append(el("li", "", line));
    bubble.append(list);
    if (extra.nextAction) bubble.append(el("p", "msg-next", extra.nextAction));
  } else {
    bubble.textContent = content;
  }

  log.append(bubble);
  if (scroll) log.lastElementChild.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return bubble;
}

async function sendChat(text) {
  const message = text.trim();
  if (!message || app.chat.busy || !app.current) return;

  const chat = app.chat;
  const questionId = app.current.id;
  const input = $("#chat-input");
  input.value = "";
  app.chat.busy = true;
  input.disabled = true;
  $("#chat-send").disabled = true;

  app.chat.messages.push({ role: "user", content: message });
  appendMessage("user", message);

  const thinking = el("div", "msg msg-thinking", "Thinking");
  $("#chat-log").append(thinking);

  try {
    const history = app.chat.messages.map((m) => ({ role: m.role, content: m.content }));
    const reply = await tutorReply(app.current, chatAnswer(), history);

    if (app.chat !== chat || app.current?.id !== questionId) return;
    thinking.remove();
    const content = reply.lines.join(" ");
    app.chat.messages.push({ role: "assistant", content });
    appendMessage("assistant", content, reply);
  } catch (err) {
    if (app.chat !== chat) return;
    thinking.remove();
    appendMessage("error", err instanceof Error ? err.message : "The tutor did not answer.");
  } finally {
    if (app.chat !== chat) return;
    app.chat.busy = false;
    input.disabled = false;
    $("#chat-send").disabled = false;
    syncChatAvailability();
    if (aiAvailable()) input.focus();
  }
}

/* ---------------------------------------------------------------- summary */

function finishRound() {
  const answered = app.round.queue
    .map((q, i) => ({ ...(app.round.results[i] ?? null), question: q, index: i }))
    .filter((r) => r.verdict);

  if (!answered.length) {
    showScreen("home");
    renderLifetime();
    renderHistory();
    toast("No answers yet. This round was not saved.");
    return;
  }

  const results = answered.filter((r) => !r.unverified);
  const score = results.reduce(
    (sum, r) => sum + (r.verdict === "correct" ? 1 : r.verdict === "partial" ? 0.5 : 0),
    0,
  );
  const total = results.length;
  const pct = total ? Math.round((score / total) * 100) : 0;

  $("#sum-score").textContent = total ? formatScore(score) : "—";
  $("#sum-total").textContent = total ? `/ ${total}` : "not checked";

  const missed = answered.filter((r) => r.verdict !== "correct");
  const uncheckedCount = answered.filter((r) => r.unverified).length;
  const learningSubjects = [...new Set(missed.map((r) => r.question.subject))].sort();
  const tone =
    total === 0
      ? "No answer was AI-checked this round. The list below is still a study plan."
      : pct === 100
        ? uncheckedCount
          ? "Every checked answer held up."
          : "Clean sweep. Every answer held up."
        : pct >= 70
          ? "Strong round. The misses are the useful part."
          : "Rough round. The missed list below is your study plan.";
  const uncheckedNote = uncheckedCount
    ? ` ${uncheckedCount} ${uncheckedCount === 1 ? "answer was" : "answers were"} not checked.`
    : "";

  $("#sum-line").textContent = total
    ? `${tone} You scored ${pct}%.${uncheckedNote}`
    : `${tone} ${answered.length} ${answered.length === 1 ? "answer" : "answers"} typed.`;

  const bySubject = new Map();
  for (const r of results) {
    const key = r.question.subject;
    const entry = bySubject.get(key) ?? { got: 0, total: 0 };
    entry.got += r.verdict === "correct" ? 1 : r.verdict === "partial" ? 0.5 : 0;
    entry.total += 1;
    bySubject.set(key, entry);
  }

  const grid = $("#sum-subjects");
  grid.replaceChildren();
  for (const [subject, entry] of [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const row = el("div", "sum-row");
    row.append(el("span", "sum-name", subject));
    const bar = el("span", "sum-bar");
    const fill = el("span", "sum-fill");
    fill.style.width = `${Math.round((entry.got / entry.total) * 100)}%`;
    fill.style.setProperty("--chip", SUBJECT_COLORS[subject] ?? "#1f6b4a");
    bar.append(fill);
    row.append(bar);
    row.append(el("span", "sum-val", `${formatScore(entry.got)}/${entry.total}`));
    grid.append(row);
  }

  const stats = readJson(STATS_KEY, { rounds: 0, answered: 0, bestPct: 0 });
  if (!app.round.saved) {
    app.round.saved = true;
    const meta = app.round.meta ?? {
      level: app.setup.level,
      subjects: [...app.setup.subjects],
      kind: app.setup.kind,
      mode: "round",
    };
    const historySaved = saveRun({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      mode: meta.mode ?? "round",
      kind: meta.kind ?? "mixed",
      level: meta.level ?? app.setup.level,
      subjects: Array.isArray(meta.subjects) ? meta.subjects : [...app.setup.subjects],
      score,
      total,
      pct,
      answered: answered.length,
      missedSubjects: learningSubjects,
      results: answered.map((r) => ({
        id: r.question.id,
        prompt: r.question.prompt,
        subject: r.question.subject,
        level: r.question.level,
        kind: r.question.kind ?? "tossup",
        verdict: r.verdict,
        answer: r.answer,
        correctAnswer: r.correctAnswer,
        unverified: r.unverified === true,
      })),
    });
    if (!historySaved) {
      toast("The run finished, but this browser could not save it. Storage is full.");
    }
    if (total > 0) {
      stats.rounds += 1;
      stats.answered += total;
      stats.bestPct = Math.max(stats.bestPct ?? 0, pct);
      writeJson(STATS_KEY, stats);
    }
  }
  $("#sum-record").textContent = `Best so far: ${Math.round(stats.bestPct)}% · ${stats.rounds} ${
    stats.rounds === 1 ? "round" : "rounds"
  } played`;

  const wrap = $("#missed-wrap");
  const list = $("#missed-list");
  list.replaceChildren();
  wrap.hidden = missed.length === 0;

  for (const r of missed) {
    const item = el("li");
    item.append(el("p", "missed-q", r.question.prompt));
    item.append(
      el("p", "missed-a", `${r.unverified ? "Not checked. Answer" : "Answer"}: ${r.correctAnswer}`),
    );
    list.append(item);
  }

  const drillWrap = $("#drill-wrap");
  const drillActions = $("#drill-actions");
  drillActions.replaceChildren();
  drillWrap.hidden = learningSubjects.length === 0;
  if (learningSubjects.length) {
    $("#drill-note").textContent =
      learningSubjects.length === 1
        ? `You missed questions in ${learningSubjects[0]}. Start a drill round on this subject.`
        : `You missed questions in ${learningSubjects.join(", ")}. Pick one subject, or drill all of them.`;
    if (learningSubjects.length > 1) {
      const all = el("button", "drill-btn drill-all", "Drill all subjects");
      all.type = "button";
      all.addEventListener("click", () => drillSubjects(learningSubjects));
      drillActions.append(all);
    }
    for (const subject of learningSubjects) {
      const button = el("button", "drill-btn", `Drill ${subject}`);
      button.type = "button";
      button.addEventListener("click", () => drillSubjects([subject]));
      drillActions.append(button);
    }
  }

  renderHistory();
  showScreen("summary");
  renderLifetime();
}

/* --------------------------------------------------------------- settings */

function renderSettings() {
  const on = puterOn();

  $("#connect-puter").hidden = on;
  $("#disconnect-puter").hidden = !app.prefs.puter;
  $("#puter-state").textContent = on
    ? `Connected. Model: ${puterModel()}.`
    : app.prefs.puter
      ? "Off for now. Click Connect Puter to reconnect."
      : "Not connected. No key needed.";

  $("#freeai-state").textContent =
    app.freeaiSession === "off"
      ? "Off for now. Recheck, or add a key below."
      : on
        ? "On. Puter checks first."
        : freeaiKey()
          ? "On. A key is saved. About 40 checks a day."
          : "On. No key needed. About 8 checks a day.";
  $("#retry-freeai").hidden = app.freeaiSession !== "off";

  $("#model-label").textContent = on ? "Puter model" : "OpenRouter model";
  $("#model-input").value = on ? puterModel() : app.prefs.model || app.config.model || "";
  $("#model-note").textContent = on
    ? "Any Puter model id. The default is a fast Gemini model. A bigger model can cost your Puter account more."
    : "Any OpenRouter model id. The default is a free model. If it is busy, the app falls back to the free router.";
  $("#key-state").textContent = app.prefs.key
    ? "An OpenRouter key is saved in this browser."
    : app.config.aiReady
      ? "The server already has an OpenRouter key. A key here overrides it."
      : "No OpenRouter key saved.";
}

function openSettings() {
  $("#key-input").value = app.prefs.key ?? "";
  $("#freeai-key-input").value = app.prefs.freeaiKey ?? "";
  $("#freeai-model-input").value = freeaiModel();
  renderSettings();
  $("#settings-modal").hidden = false;
  window.setTimeout(() => $("#freeai-key-input").focus(), 40);
}

function closeSettings() {
  $("#settings-modal").hidden = true;
}

function saveSettings() {
  const model = $("#model-input").value.trim();
  app.prefs.key = $("#key-input").value.trim();
  app.prefs.freeaiKey = $("#freeai-key-input").value.trim();
  app.prefs.freeaiModel = $("#freeai-model-input").value.trim();

  if (puterOn()) {
    app.prefs.puterModel = model === PUTER_MODEL ? "" : model;
  } else {
    app.prefs.model = model || app.config.model || "";
  }

  // A new key may work after a failure. Let the next check try Free.ai again.
  app.freeaiSession = "unknown";

  writeJson(PREF_KEY, app.prefs);
  renderAiStatus();
  renderSettings();
  closeSettings();
  toast(
    puterOn()
      ? "Saved. Puter checks your answers."
      : freeaiOn()
        ? "Saved. Free.ai checks your answers."
        : app.prefs.key
          ? "Key saved. AI checks are on."
          : "Saved.",
  );
}

function clearOpenRouterKey() {
  app.prefs = { ...app.prefs, key: "" };
  writeJson(PREF_KEY, app.prefs);
  $("#key-input").value = "";
  $("#key-state").textContent = "OpenRouter key cleared.";
  renderAiStatus();
  toast("OpenRouter key removed from this browser.");
}

function retryFreeai() {
  app.freeaiSession = "unknown";
  renderSettings();
  renderAiStatus();
  toast("Free.ai is back on. The next check tries it.");
}

/* ----------------------------------------------------------------- events */

function bindEvents() {
  $("#start-round").addEventListener("click", () => startRound());

  for (const button of document.querySelectorAll("[data-level]")) {
    button.addEventListener("click", () => {
      app.setup.level = button.dataset.level;
      for (const other of document.querySelectorAll("[data-level]")) {
        const active = other === button;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-checked", String(active));
      }
      app.setup.subjects = new Set(subjectsForLevel(app.setup.level));
      renderChips();
    });
  }

  for (const button of document.querySelectorAll("[data-length]")) {
    button.addEventListener("click", () => {
      app.setup.length = Number(button.dataset.length);
      for (const other of document.querySelectorAll("[data-length]")) {
        const active = other === button;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-checked", String(active));
      }
    });
  }

  for (const button of document.querySelectorAll("[data-kind]")) {
    button.addEventListener("click", () => {
      app.setup.kind = button.dataset.kind;
      for (const other of document.querySelectorAll("[data-kind]")) {
        const active = other === button;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-checked", String(active));
      }
    });
  }

  $("#answer-form").addEventListener("submit", submitAnswer);
  $("#hint-btn").addEventListener("click", hint);
  $("#reveal-btn").addEventListener("click", reveal);
  $("#quit-round").addEventListener("click", () => {
    if (!app.round || app.busy) return;
    finishRound();
  });

  $("#chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    sendChat($("#chat-input").value);
  });

  $("#again-btn").addEventListener("click", () => startRound());
  $("#home-btn").addEventListener("click", () => {
    showScreen("home");
    renderLifetime();
    renderHistory();
  });

  $("#open-settings").addEventListener("click", openSettings);
  $("#connect-puter").addEventListener("click", connectPuter);
  $("#disconnect-puter").addEventListener("click", disconnectPuter);
  $("#retry-freeai").addEventListener("click", retryFreeai);
  $("#close-settings").addEventListener("click", closeSettings);
  $("#save-settings").addEventListener("click", saveSettings);
  $("#clear-key").addEventListener("click", clearOpenRouterKey);
  document.querySelector("[data-close-settings]").addEventListener("click", closeSettings);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#settings-modal").hidden) closeSettings();

    const tag = event.target?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON" || tag === "A";
    if (
      event.key === "Enter" &&
      !typing &&
      !$("#result").hidden &&
      !$("#screen-quiz").hidden
    ) {
      event.preventDefault();
      nextQuestion();
    }
  });
}

boot();
