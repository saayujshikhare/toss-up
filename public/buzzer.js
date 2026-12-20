/**
 * Toss-Up Buzzer: live Science Bowl rooms over WebSocket.
 * The reader (host) reads and judges. Teams buzz from their own devices.
 * Scoring follows the DOE National Science Bowl rules (see lib/buzzer.ts).
 */

const $ = (sel, root = document) => root.querySelector(sel);

const SESSION_KEY = "tossup.buzzer.session.v1";
const SOUND_KEY = "tossup.buzzer.sound.v1";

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

const LEVEL_LABEL = { middle: "Middle school", high: "High school", both: "Middle + high" };
const PHASE_LABEL = {
  ready: "Get ready",
  question: "Buzz in",
  buzzed: "Answer",
  steal: "Steal",
  bonus: "Bonus",
  reveal: "Revealed",
};

const B = {
  ws: null,
  state: null,
  code: null,
  token: null,
  skew: 0,
  pending: [],
  reconnectTimer: 0,
  closedByUs: false,
  awaitingResume: false,
  buzzSent: null,
  lastPhaseKey: "",
  sound: readSound(),
};

/* --------------------------------------------------------------- storage */

function readSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value.code === "string" && typeof value.token === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

function writeSession(value) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(value));
  } catch {
    /* private mode: keep going */
  }
}

function clearSession() {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* private mode: keep going */
  }
}

function readSound() {
  try {
    return localStorage.getItem(SOUND_KEY) !== "off";
  } catch {
    return true;
  }
}

function writeSound(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? "on" : "off");
  } catch {
    /* private mode: keep going */
  }
}

/* --------------------------------------------------------------- helpers */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

let toastTimer = 0;
function toast(message, ms = 2600) {
  const node = $("#toast");
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.hidden = true;
  }, ms);
}

function showFormError(message) {
  const node = $("#landing-error");
  node.textContent = message;
  node.hidden = false;
}

function clearFormError() {
  const node = $("#landing-error");
  node.hidden = true;
  node.textContent = "";
}

function inviteLink(code) {
  const url = new URL("/buzzer", location.origin);
  url.searchParams.set("room", code);
  return url.toString();
}

function inviteText(code) {
  return `Join Toss-Up Buzzer: ${inviteLink(code)} (room code ${code})`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      toast("Copied.");
      return;
    }
  } catch {
    /* use the fallback below */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    toast(ok ? "Copied." : "Copy failed. Select the code and copy it.");
  } catch {
    toast("Copy failed. Select the code and copy it.");
  }
}

/* ----------------------------------------------------------------- audio */

let audio = null;

function beep(kind) {
  if (!B.sound) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audio ??= new Ctx();
    if (audio.state === "suspended") audio.resume().catch(() => {});
    const tones =
      {
        buzz: [[740, 0, 0.16, "square"]],
        right: [
          [660, 0, 0.11, "sine"],
          [990, 0.1, 0.18, "sine"],
        ],
        ok: [[392, 0, 0.14, "sine"]],
        wrong: [
          [220, 0, 0.18, "sawtooth"],
          [175, 0.13, 0.22, "sawtooth"],
        ],
        tick: [[560, 0, 0.05, "sine"]],
      }[kind] ?? [];
    const now = audio.currentTime;
    for (const [freq, offset, dur, type] of tones) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.11, now + offset + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + offset);
      osc.stop(now + offset + dur + 0.03);
    }
  } catch {
    /* sound is optional */
  }
}

function renderSoundButton() {
  const button = $("#bz-sound");
  button.setAttribute("aria-pressed", String(B.sound));
  button.setAttribute("aria-label", B.sound ? "Turn buzzer sounds off" : "Turn buzzer sounds on");
  button.title = B.sound ? "Buzzer sounds on" : "Buzzer sounds off";
  button.classList.toggle("is-muted", !B.sound);
}

/* ---------------------------------------------------------------- socket */

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws`;
}

function connect() {
  if (B.ws && (B.ws.readyState === WebSocket.OPEN || B.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  B.closedByUs = false;
  let ws;
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    showFormError("The buzzer could not connect to the server.");
    return;
  }
  B.ws = ws;

  ws.addEventListener("open", () => {
    if (B.ws !== ws) return;
    const queued = B.pending.splice(0);
    // A saved session resumes first, so an action queued during a reconnect
    // (a buzz or a reader click) lands in the room instead of failing.
    const resuming = Boolean(B.code && B.token);
    if (resuming) {
      B.awaitingResume = true;
      try {
        ws.send(JSON.stringify({ type: "resume", code: B.code, token: B.token }));
      } catch {
        /* socket closed again */
      }
    }
    for (const msg of queued) {
      if (resuming && msg.type === "resume") continue;
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        /* socket closed again */
      }
    }
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleMessage(msg);
  });

  ws.addEventListener("close", () => {
    if (B.ws === ws) B.ws = null;
    if (B.closedByUs) return;
    if (B.code && B.token) {
      clearTimeout(B.reconnectTimer);
      B.reconnectTimer = window.setTimeout(() => connect(), 1200);
    } else if (B.pending.length) {
      B.pending = [];
      showFormError("The buzzer could not reach the server. Check that it is running, then try again.");
    }
  });

  ws.addEventListener("error", () => {
    /* the close event runs next */
  });
}

function send(msg) {
  if (B.ws && B.ws.readyState === WebSocket.OPEN) {
    B.ws.send(JSON.stringify(msg));
    return;
  }
  B.pending.push(msg);
  connect();
}

function leaveLocally(notice = "") {
  clearSession();
  B.closedByUs = true;
  clearTimeout(B.reconnectTimer);
  try {
    B.ws?.close();
  } catch {
    /* already closed */
  }
  B.ws = null;
  B.pending = [];
  B.state = null;
  B.code = null;
  B.token = null;
  B.awaitingResume = false;
  B.buzzSent = null;
  B.lastPhaseKey = "";
  B.skew = 0;
  showLanding(notice);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "welcome") {
    B.code = msg.code;
    B.token = msg.token;
    B.awaitingResume = false;
    writeSession({ code: msg.code, token: msg.token });
    clearFormError();
    showRoom();
    return;
  }

  if (msg.type === "state") {
    const prevKey = B.lastPhaseKey;
    B.state = msg;
    B.code = msg.code;
    B.awaitingResume = false;
    B.skew = (typeof msg.now === "number" ? msg.now : Date.now()) - Date.now();
    B.buzzSent = null;
    showRoom();
    const key = stateKey(msg);
    if (key !== prevKey) {
      B.lastPhaseKey = key;
      cueSound(msg, prevKey);
      announce(msg);
    }
    return;
  }

  if (msg.type === "error") {
    const text = typeof msg.message === "string" ? msg.message : "Something went wrong.";
    if (B.awaitingResume) {
      B.awaitingResume = false;
      leaveLocally(text);
    } else if (B.state) {
      toast(text);
    } else if (B.code && B.token) {
      leaveLocally(text);
    } else {
      showFormError(text);
    }
    return;
  }

  if (msg.type === "left") {
    leaveLocally("");
    return;
  }

  if (msg.type === "kicked") {
    leaveLocally("The reader removed your team from the room.");
    return;
  }

  if (msg.type === "closed") {
    leaveLocally("The room closed.");
  }
}

/* --------------------------------------------------------------- screens */

function showLanding(notice = "") {
  $("#bz-landing").hidden = false;
  $("#bz-room").hidden = true;
  $("#bz-view").replaceChildren();
  if (notice) showFormError(notice);
  else clearFormError();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function showRoom() {
  $("#bz-landing").hidden = true;
  $("#bz-room").hidden = false;
  renderRoom();
}

/* ---------------------------------------------------------------- timers */

function timerHtml(s, totalMs, label) {
  if (s.paused) {
    return `<div class="bz-timer is-paused"><span class="bz-timer-label">Paused — the reader is reconnecting…</span></div>`;
  }
  if (typeof s.deadline !== "number") return "";
  return `<div class="bz-timer" data-deadline="${s.deadline}" data-total="${totalMs}">
    <div class="bz-timer-head">
      <span class="bz-timer-label">${esc(label)}</span>
      <span class="bz-timer-count" data-count></span>
    </div>
    <div class="bz-timer-track"><span class="bz-timer-bar" data-bar></span></div>
  </div>`;
}

function tick() {
  const nodes = document.querySelectorAll("[data-deadline]");
  if (!B.state || !nodes.length) return;
  const now = Date.now() + B.skew;
  for (const node of nodes) {
    const deadline = Number(node.dataset.deadline);
    const total = Number(node.dataset.total) || 1;
    const left = Math.max(0, deadline - now);
    const secs = Math.ceil(left / 1000);
    const count = node.querySelector("[data-count]");
    if (count) count.textContent = left <= 0 ? "Time!" : `${secs}s`;
    const bar = node.querySelector("[data-bar]");
    if (bar) {
      bar.style.transform = `scaleX(${Math.max(0, Math.min(1, left / total)).toFixed(3)})`;
    }
    const warn = left <= 5000;
    node.classList.toggle("is-warn", warn);
    if (warn && !node.dataset.warned) {
      node.dataset.warned = "1";
      beep("tick");
    }
  }
}

window.setInterval(tick, 100);

/* ----------------------------------------------------------------- state */

function stateKey(s) {
  return [
    s.phase,
    s.index,
    s.buzz ? `${s.buzz.teamId}:${s.buzz.memberId}:${s.buzz.steal ? "s" : "n"}` : "-",
    s.bonusResult ? (s.bonusResult.correct ? "bc" : "bw") : "-",
    s.result ? `${s.result.outcome}${s.result.steal ? "s" : ""}` : "-",
  ].join("|");
}

function cueSound(s, prevKey) {
  if (!prevKey) return;
  const prevPhase = prevKey.split("|")[0];
  if (s.phase === "buzzed") {
    beep("buzz");
    return;
  }
  if (s.phase === "steal" && prevPhase !== "steal") {
    beep("wrong");
    return;
  }
  if (s.phase === "bonus") {
    beep("right");
    return;
  }
  if (s.phase === "reveal") {
    if (s.bonusResult) beep(s.bonusResult.correct ? "right" : "ok");
    else if (s.result?.outcome === "correct") beep("right");
    else beep("wrong");
  }
}

function subjectChip(q) {
  const color = SUBJECT_COLORS[q.subject] ?? "#1f6b4a";
  return `<span class="subj" style="--chip:${color}">${esc(q.subject)}</span>`;
}

function qMetaHtml(q) {
  const format = q.format === "choice" ? "Multiple choice" : "Short answer";
  const level = q.level === "high" ? "High school" : "Middle school";
  const kind = q.kind === "bonus" ? "Bonus" : "Toss-up";
  return `<div class="bz-qmeta">
    ${subjectChip(q)}
    <span class="tag${q.kind === "bonus" ? " tag-bonus" : ""}">${kind}</span>
    <span class="tag">${format}</span>
    <span class="tag">${level}</span>
  </div>`;
}

function promptHtml(q) {
  if (!q || !q.prompt) return "";
  const choices =
    Array.isArray(q.choices) && q.choices.length
      ? `<ol class="choices">${q.choices
          .map(
            (choice, i) =>
              `<li><span class="choice-letter">${"WXYZ"[i] ?? "?"}</span><span>${esc(choice)}</span></li>`,
          )
          .join("")}</ol>`
      : "";
  return `${qMetaHtml(q)}<h2 class="qprompt">${esc(q.prompt)}</h2>${choices}`;
}

/** Reader-only answer key. */
function keyHtml(q, label) {
  if (!q || !q.answer) return "";
  const steps = Array.isArray(q.steps)
    ? q.steps.map((step) => `<li>${esc(step)}</li>`).join("")
    : "";
  return `<aside class="bz-key">
    <p class="bz-key-label">${esc(label)} · reader only</p>
    <p class="bz-key-answer">${esc(q.answer)}</p>
    ${steps ? `<ol class="bz-key-steps">${steps}</ol>` : ""}
  </aside>`;
}

function answerBlockHtml(label, q) {
  if (!q || !q.answer) return "";
  const steps = Array.isArray(q.steps)
    ? q.steps.map((step) => `<li>${esc(step)}</li>`).join("")
    : "";
  return `<div class="bz-answer">
    <p class="bz-answer-label">${esc(label)}</p>
    <p class="bz-answer-text">${esc(q.answer)}</p>
    ${steps ? `<ol class="bz-steps">${steps}</ol>` : ""}
    ${q.source ? `<p class="source">${esc(q.source)}</p>` : ""}
  </div>`;
}

function scoreboardHtml(s) {
  const cards = s.teams
    .map((team) => {
      const isYou = Boolean(s.you && s.you.teamId === team.id);
      const classes = ["sb-team"];
      if (isYou) classes.push("is-you");
      if (s.eligibleTeamIds.includes(team.id)) classes.push("is-open");
      if (s.tried.includes(team.id) && (s.phase === "steal" || s.phase === "reveal")) {
        classes.push("is-out");
      }
      if (s.buzz && s.buzz.teamId === team.id && (s.phase === "buzzed" || s.phase === "bonus")) {
        classes.push("is-buzzing");
      }
      if (s.tossupWinner === team.id && (s.phase === "bonus" || s.phase === "reveal")) {
        classes.push("is-winner");
      }
      const members = team.members
        .map((member) => {
          const tally = [member.correct ? `${member.correct} right` : "", member.wrong ? `${member.wrong} wrong` : ""]
            .filter(Boolean)
            .join(" · ");
          return `<li>
            <span class="sb-mname">${esc(member.name)}</span>
            <span class="sb-mtally">${tally || "—"}</span>
          </li>`;
        })
        .join("");
      return `<div class="${classes.join(" ")}">
        <div class="sb-top">
          <span class="sb-name">${esc(team.name)}${isYou ? ' <span class="sb-you">you</span>' : ""}</span>
          <span class="sb-dot ${team.connected ? "is-on" : ""}" title="${team.connected ? "Connected" : "Offline"}"></span>
        </div>
        <div class="sb-score">${team.score}</div>
        <ul class="sb-members">${members}</ul>
      </div>`;
    })
    .join("");
  return `<section class="bz-board" aria-label="Scoreboard">${cards}</section>`;
}

function stageHead(s, isHost) {
  const step =
    s.phase === "bonus"
      ? `Bonus after toss-up ${s.index + 1}`
      : `Toss-up ${s.index + 1} of ${s.total}`;
  return `<div class="quiz-head bz-stagehead">
    <span class="mono">${step}</span>
    <span class="bz-stagehead-right">
      <span class="bz-pill bz-pill-${s.phase}">${PHASE_LABEL[s.phase] ?? ""}</span>
      ${isHost ? `<button class="link-btn" type="button" data-action="end">End match</button>` : ""}
    </span>
  </div>`;
}

function revealSummary(s) {
  const parts = [];
  // Every wrong answer in a 2-4 team steal chain stays in the summary.
  for (const a of Array.isArray(s.attempts) ? s.attempts : []) {
    parts.push(
      a.steal
        ? `${a.memberName} (${a.teamName}) missed the steal. No penalty.`
        : `${a.memberName} (${a.teamName}) answered wrong. −4.`,
    );
  }
  const r = s.result;
  if (r) {
    if (r.outcome === "correct") {
      parts.push(`${r.memberName} (${r.teamName}) answered correctly. +4.`);
    } else if (r.outcome === "timeout") {
      parts.push("No one buzzed.");
    } else if (r.outcome === "wrong" && !s.tossupWinner) {
      parts.push("No other team stole it.");
    }
  }
  if (s.bonusResult) {
    parts.push(
      s.bonusResult.correct
        ? `${s.bonusResult.teamName} answered the bonus. +10.`
        : `${s.bonusResult.teamName} missed the bonus. No penalty.`,
    );
  }
  return parts.join(" ");
}

function standings(s) {
  return [...s.teams].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function finalHtml(s) {
  const ranked = standings(s);
  const top = ranked[0];
  const tied = top ? ranked.filter((t) => t.score === top.score).length > 1 : false;
  const title = !top ? "Match complete" : tied ? "It's a tie!" : `${top.name} wins!`;
  const lead = !top
    ? "No teams played this match."
    : tied
      ? `A tie at ${top.score} points. Run it back for a rematch.`
      : `${top.name} finished with ${top.score} points.`;
  const cards = ranked
    .map((team, i) => {
      const rows = team.members
        .map(
          (m) =>
            `<tr><td>${esc(m.name)}</td><td>${m.buzzes}</td><td>${m.correct}</td><td>${m.wrong}</td></tr>`,
        )
        .join("");
      return `<section class="bz-final-team">
        <header class="bz-final-row">
          <span class="bz-rank">${i + 1}</span>
          <h2>${esc(team.name)}</h2>
          <span class="bz-final-score">${team.score}</span>
        </header>
        <table class="bz-stats">
          <thead><tr><th>Member</th><th>Buzzes</th><th>Right</th><th>Wrong</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </section>`;
    })
    .join("");
  return `<div class="bz-final-head">
      <p class="eyebrow">Match complete · ${LEVEL_LABEL[s.level] ?? ""}</p>
      <h1 class="bz-title">${esc(title)}</h1>
      <p class="lead">${esc(lead)}</p>
    </div>
    <div class="bz-final-grid">${cards}</div>`;
}

/* ------------------------------------------------------------------ host */

function hostHtml(s) {
  if (s.phase === "lobby") return hostLobbyHtml(s);
  if (s.phase === "ended") return hostEndedHtml(s);
  return scoreboardHtml(s) + hostStageHtml(s);
}

function hostLobbyHtml(s) {
  const teams = s.teams.length
    ? s.teams
        .map(
          (team) => `<li class="lobby-team">
            <div class="lobby-team-main">
              <strong>${esc(team.name)}</strong>
              <span class="lobby-members">${team.members.map((m) => esc(m.name)).join(" · ")}</span>
            </div>
            <span class="sb-dot ${team.connected ? "is-on" : ""}" title="${team.connected ? "Connected" : "Offline"}"></span>
            <button class="link-btn" type="button" data-action="kick" data-team="${esc(team.id)}">Remove</button>
          </li>`,
        )
        .join("")
    : `<li class="lobby-empty">No teams yet. Share the code <strong>${esc(s.code)}</strong>.</li>`;

  const enough = s.teams.length >= 2;
  const settings = [
    LEVEL_LABEL[s.level] ?? s.level,
    `${s.count} toss-ups`,
    s.bonuses ? "toss-up + bonus" : "toss-up only",
  ].join(" · ");

  return `<div class="bz-head">
      <p class="eyebrow">Reader / moderator · ${esc(settings)}</p>
      <h1 class="bz-title">Room <span class="bz-code">${esc(s.code)}</span></h1>
      <p class="lead">
        Teams open <strong>${esc(location.origin)}/buzzer</strong> on their own devices, pick
        <em>Join a team</em>, and enter this code. This screen is the reader's key: it shows
        every answer.
      </p>
    </div>
    <div class="bz-lobby-grid">
      <section class="bz-card">
        <h2 class="bz-card-title">Teams (${s.teams.length}/4)</h2>
        <ul class="lobby-list">${teams}</ul>
        <p class="field-note">
          2 to 4 teams. Each team has 1 to 4 members. A team with one member plays as an individual.
        </p>
        <div class="bz-actions">
          <button class="btn btn-primary btn-start" type="button" data-action="start" ${enough ? "" : "disabled"}>
            ${enough ? "Start match →" : `Waiting for 2 teams (${s.teams.length}/2)…`}
          </button>
          <button class="btn btn-ghost" type="button" data-action="copy-invite">Copy invite</button>
          <button class="link-btn" type="button" data-action="close">Close room</button>
        </div>
      </section>
      <section class="bz-card bz-rules">
        <h2 class="bz-card-title">Science Bowl rules in this buzzer</h2>
        <ul class="bz-rule-list">
          <li><strong>Toss-up +4 / −4.</strong> Buzz in while the question is shown. A wrong answer costs 4 points.</li>
          <li><strong>5 seconds to answer.</strong> The player who buzzed answers aloud. You mark it right or wrong.</li>
          <li><strong>Steal.</strong> After a wrong answer, each other team gets 5 seconds to buzz and 5 seconds to answer. A wrong steal costs 0.</li>
          <li><strong>Bonus +10.</strong> The toss-up winner answers a bonus question in 20 seconds. It matches the toss-up subject when the bank has one. Wrong bonus costs 0.</li>
          <li><strong>One try per team.</strong> Each team answers a toss-up at most once.</li>
        </ul>
      </section>
    </div>`;
}

function hostStageHtml(s) {
  const q = s.question;

  if (s.phase === "ready") {
    const format = q?.format === "choice" ? "multiple choice" : "short answer";
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      ${promptHtml(q)}
      ${keyHtml(q, "Toss-up answer")}
      <p class="bz-hint">
        Announce: “Toss-up, ${esc(q?.subject ?? "science")}, ${format}.” Then read the question
        aloud and open the buzzers.
      </p>
      <div class="bz-actions">
        <button class="btn btn-primary btn-start" type="button" data-action="open">
          Read &amp; open buzzers →
        </button>
        <button class="link-btn" type="button" data-action="reveal">Skip question</button>
      </div>
    </article>`;
  }

  if (s.phase === "question") {
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      ${promptHtml(q)}
      ${timerHtml(s, s.timing?.buzzMs ?? 15000, "Buzz window — read the question")}
      <p class="bz-statusline" role="status">
        ${s.paused ? "Paused." : s.teams.length ? "Waiting for a buzz…" : "No teams."}
      </p>
      ${keyHtml(q, "Toss-up answer")}
      <div class="bz-actions">
        <button class="btn btn-ghost" type="button" data-action="reveal">No buzz — reveal answer</button>
      </div>
    </article>`;
  }

  if (s.phase === "buzzed" && s.buzz) {
    const b = s.buzz;
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      <div class="bz-buzz-banner ${b.steal ? "is-steal" : "is-mine"}">
        <span class="bz-buzz-who">${esc(b.memberName)} · ${esc(b.teamName)}</span>
        <span class="bz-buzz-sub">${b.steal ? "Steal buzz!" : "Buzzed in!"} Listen for the answer aloud.</span>
      </div>
      ${timerHtml(s, s.timing?.answerMs ?? 5000, "Answer aloud — 5 seconds")}
      ${promptHtml(q)}
      ${keyHtml(q, "Toss-up answer")}
      <div class="bz-actions bz-judge">
        <button class="btn btn-judge-right" type="button" data-action="judge" data-correct="1">Correct (+4)</button>
        <button class="btn btn-judge-wrong" type="button" data-action="judge" data-correct="0">
          ${b.steal ? "Wrong — no penalty" : "Wrong (−4)"}
        </button>
      </div>
    </article>`;
  }

  if (s.phase === "steal") {
    const missed = s.result
      ? `${s.result.memberName} (${s.result.teamName}) missed${s.result.points < 0 ? " · −4" : ""}.`
      : "Wrong answer.";
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      <div class="bz-buzz-banner is-wrong">
        <span class="bz-buzz-who">${esc(missed)}</span>
        <span class="bz-buzz-sub">Steal chance for the other teams.</span>
      </div>
      ${timerHtml(s, s.timing?.stealMs ?? 5000, "Steal buzz window — 5 seconds")}
      ${promptHtml(q)}
      <p class="bz-hint">
        Each other team gets one chance. A wrong steal costs 0 and the question moves to the
        next team with a chance.
      </p>
      ${keyHtml(q, "Toss-up answer")}
      <div class="bz-actions">
        <button class="btn btn-ghost" type="button" data-action="reveal">No steal — reveal answer</button>
      </div>
    </article>`;
  }

  if (s.phase === "bonus") {
    const winner = s.teams.find((t) => t.id === s.tossupWinner);
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      <div class="bz-buzz-banner is-bonus is-mine">
        <span class="bz-buzz-who">Bonus · ${esc(winner?.name ?? "Team")}</span>
        <span class="bz-buzz-sub">+10 points · 20 seconds · only this team answers</span>
      </div>
      ${timerHtml(s, s.timing?.bonusMs ?? 20000, "Bonus — warning at 5 seconds")}
      ${promptHtml(s.bonusQuestion)}
      ${keyHtml(s.bonusQuestion, "Bonus answer")}
      <div class="bz-actions bz-judge">
        <button class="btn btn-judge-right" type="button" data-action="judge" data-correct="1">Correct (+10)</button>
        <button class="btn btn-judge-wrong" type="button" data-action="judge" data-correct="0">No points</button>
      </div>
    </article>`;
  }

  if (s.phase === "reveal") {
    const isLast = s.index + 1 >= s.total;
    return `${stageHead(s, true)}
    <article class="qcard bz-qcard">
      <div class="bz-reveal-line">${esc(revealSummary(s))}</div>
      ${answerBlockHtml("Toss-up answer", q)}
      ${s.bonusQuestion ? answerBlockHtml("Bonus answer", s.bonusQuestion) : ""}
      <div class="bz-actions">
        <button class="btn btn-primary btn-start" type="button" data-action="next">
          ${isLast ? "See final scores →" : "Next toss-up →"}
        </button>
        <button class="link-btn" type="button" data-action="end">End match</button>
      </div>
    </article>`;
  }

  return hostLobbyHtml(s);
}

function hostEndedHtml(s) {
  return `${finalHtml(s)}
  <div class="bz-actions bz-final-actions">
    <button class="btn btn-primary" type="button" data-action="rematch">Rematch (same teams)</button>
    <button class="btn btn-ghost" type="button" data-action="close">Close room</button>
  </div>`;
}

/* ------------------------------------------------------------------ team */

function teamHtml(s) {
  if (s.phase === "lobby") return teamLobbyHtml(s);
  if (s.phase === "ended") return teamEndedHtml(s);
  return scoreboardHtml(s) + teamStageHtml(s);
}

function teamLobbyHtml(s) {
  const you = s.you;
  const myTeam = s.teams.find((t) => t.id === you?.teamId);
  const teams = s.teams
    .map(
      (team) => `<li class="lobby-team">
        <div class="lobby-team-main">
          <strong>${esc(team.name)}${you && you.teamId === team.id ? ' <span class="sb-you">you</span>' : ""}</strong>
          <span class="lobby-members">${team.members.map((m) => esc(m.name)).join(" · ")}</span>
        </div>
        <span class="sb-dot ${team.connected ? "is-on" : ""}"></span>
      </li>`,
    )
    .join("");
  return `<div class="bz-head">
      <p class="eyebrow">You are in · ${esc(you?.teamName ?? "Team")}</p>
      <h1 class="bz-title">Room <span class="bz-code">${esc(s.code)}</span></h1>
      <p class="lead">
        ${myTeam ? `Members: ${myTeam.members.map((m) => esc(m.name)).join(" · ")}.` : ""}
        Waiting for the reader to start the match.
      </p>
    </div>
    <section class="bz-card">
      <h2 class="bz-card-title">Teams in the room (${s.teams.length}/4)</h2>
      <ul class="lobby-list">${teams}</ul>
      <p class="field-note">
        ${
          s.teams.length < 2
            ? "At least 2 teams are needed. The reader starts the match."
            : "Ready. The reader will start the match when everyone is in."
        }
      </p>
    </section>`;
}

function teamStageHtml(s) {
  const you = s.you;
  const myTeam = s.teams.find((t) => t.id === you?.teamId);
  if (!you || !myTeam) {
    return `${stageHead(s, false)}<article class="qcard bz-qcard"><p class="bz-hint">Waiting for the room…</p></article>`;
  }
  const eligible = s.eligibleTeamIds.includes(you.teamId);

  if (s.phase === "ready") {
    const q = s.question;
    const format = q?.format === "choice" ? "Multiple choice" : "Short answer";
    return `${stageHead(s, false)}
    <article class="qcard bz-qcard bz-teamcard">
      ${q ? `<div class="bz-qmeta">${subjectChip(q)}<span class="tag">Toss-up</span><span class="tag">${format}</span><span class="tag">${q.level === "high" ? "High school" : "Middle school"}</span></div>` : ""}
      <h2 class="qprompt bz-getready">Get ready for a toss-up.</h2>
      <p class="bz-hint">
        ${s.paused ? "Paused — waiting for the reader." : "Listen to the reader. Buzzers open when the question shows."}
      </p>
    </article>`;
  }

  if (s.phase === "question" || s.phase === "steal") {
    const tried = s.tried.includes(you.teamId);
    const isSteal = s.phase === "steal";
    const banner =
      isSteal && s.result
        ? `<div class="bz-buzz-banner is-wrong">
            <span class="bz-buzz-who">${esc(s.result.memberName)} · ${esc(s.result.teamName)} missed${s.result.points < 0 ? " (−4)" : ""}</span>
            <span class="bz-buzz-sub">Steal chance! Buzz in within 5 seconds.</span>
          </div>`
        : "";
    let pad;
    if (eligible) {
      pad = `<p class="buzz-pad-title">Tap your name to buzz</p>
        <div class="buzz-grid">${myTeam.members
          .map(
            (m) => `<button class="buzz-btn" type="button" data-action="buzz" data-member="${esc(m.id)}" ${B.buzzSent ? "disabled" : ""}>
              <span class="buzz-btn-name">${esc(m.name)}</span>
              <span class="buzz-btn-sub">${B.buzzSent === m.id ? "Buzzing…" : "Buzz"}</span>
            </button>`,
          )
          .join("")}</div>`;
    } else {
      const note = s.paused
        ? "Paused — waiting for the reader."
        : tried
          ? "Your team already answered this toss-up."
          : "Wait for the next chance.";
      pad = `<p class="buzz-pad-title">${note}</p>`;
    }
    return `${stageHead(s, false)}
    ${banner}
    ${timerHtml(s, isSteal ? s.timing?.stealMs ?? 5000 : s.timing?.buzzMs ?? 15000, isSteal ? "Steal window — buzz in!" : "Buzz in when you know it")}
    <article class="qcard bz-qcard">${promptHtml(s.question)}</article>
    <section class="buzz-pad" aria-label="Buzzers">${pad}</section>`;
  }

  if (s.phase === "buzzed" && s.buzz) {
    const b = s.buzz;
    const mine = b.teamId === you.teamId;
    return `${stageHead(s, false)}
    <div class="bz-buzz-banner ${mine ? "is-mine" : ""} ${b.steal ? "is-steal" : ""}">
      <span class="bz-buzz-who">${esc(b.memberName)} · ${esc(b.teamName)}</span>
      <span class="bz-buzz-sub">${
        mine
          ? b.steal
            ? "Steal buzz! Answer aloud in 5 seconds."
            : "You buzzed! Answer aloud in 5 seconds."
          : "If they miss, your team can steal."
      }</span>
    </div>
    ${timerHtml(s, s.timing?.answerMs ?? 5000, mine ? "Answer aloud" : "Opponent is answering")}
    <article class="qcard bz-qcard">${promptHtml(s.question)}</article>`;
  }

  if (s.phase === "bonus") {
    const winner = s.teams.find((t) => t.id === s.tossupWinner);
    const mine = s.tossupWinner === you.teamId;
    return `${stageHead(s, false)}
    ${timerHtml(s, s.timing?.bonusMs ?? 20000, mine ? "Bonus — answer aloud in 20 seconds" : `Bonus for ${winner?.name ?? "the other team"}`)}
    <article class="qcard bz-qcard">
      <div class="bz-buzz-banner is-bonus ${mine ? "is-mine" : ""}">
        <span class="bz-buzz-who">${mine ? "Bonus for your team · +10" : `Bonus for ${esc(winner?.name ?? "the other team")}`}</span>
        <span class="bz-buzz-sub">${
          mine
            ? "Talk it over. The captain answers aloud. 20 seconds."
            : "Only that team can answer. No penalty for a miss."
        }</span>
      </div>
      ${promptHtml(s.bonusQuestion)}
    </article>`;
  }

  if (s.phase === "reveal") {
    return `${stageHead(s, false)}
    <article class="qcard bz-qcard">
      <div class="bz-reveal-line">${esc(revealSummary(s))}</div>
      ${answerBlockHtml("Toss-up answer", s.question)}
      ${s.bonusQuestion ? answerBlockHtml("Bonus answer", s.bonusQuestion) : ""}
      <p class="bz-hint">Waiting for the reader to continue…</p>
    </article>`;
  }

  return teamLobbyHtml(s);
}

function teamEndedHtml(s) {
  return `${finalHtml(s)}
  <div class="bz-actions bz-final-actions">
    <p class="bz-hint bz-final-note">Wait for the reader to start a rematch, or leave the room.</p>
    <a class="btn btn-ghost" href="/">Solo practice</a>
    <button class="btn btn-ghost" type="button" data-action="leave">Leave room</button>
  </div>`;
}

/* ---------------------------------------------------------------- render */

/** Screen-reader announcement for each new phase. */
function announce(s) {
  const live = $("#bz-live");
  if (!live) return;
  let text = "";
  if (s.phase === "buzzed" && s.buzz) {
    text = `${s.buzz.memberName} from ${s.buzz.teamName} buzzed. ${Math.round((s.timing?.answerMs ?? 5000) / 1000)} seconds to answer.`;
  } else if (s.phase === "steal") {
    text = "Steal chance. Other teams can buzz.";
  } else if (s.phase === "bonus") {
    const team = s.teams.find((t) => t.id === s.tossupWinner);
    text = `Bonus question for ${team?.name ?? "the toss-up winner"}.`;
  } else if (s.phase === "reveal") {
    text = `Answer revealed. ${revealSummary(s)}`;
  } else if (s.phase === "question") {
    text = "Buzzers open.";
  } else if (s.phase === "ready") {
    text = `Toss-up ${s.index + 1} of ${s.total}. Get ready.`;
  }
  if (text) live.textContent = text;
}

/** Keep keyboard focus on the same control across a re-render. */
function focusSelector(node) {
  const data = node?.dataset;
  if (!data?.action) return "";
  let sel = `[data-action="${data.action}"]`;
  if (data.member) sel += `[data-member="${data.member}"]`;
  if (data.correct) sel += `[data-correct="${data.correct}"]`;
  if (data.team) sel += `[data-team="${data.team}"]`;
  return sel;
}

function renderRoom() {
  const view = $("#bz-view");
  const active = document.activeElement;
  const keep = active && view.contains(active) ? focusSelector(active) : "";
  const s = B.state;
  if (!s) {
    view.innerHTML = `<div class="bz-card bz-connecting"><p class="bz-hint">Connecting to the room…</p></div>`;
    return;
  }
  const html = s.role === "host" ? hostHtml(s) : teamHtml(s);
  const roleLabel = s.role === "host" ? "Reader · moderator" : `Team ${s.you?.teamName ?? ""}`;
  view.innerHTML = `<div class="bz-roombar">
      <div class="bz-roombar-left">
        <button class="bz-codechip" type="button" data-action="copy-code" title="Copy the room code and invite link">
          Room <strong>${esc(s.code)}</strong> · Copy
        </button>
        <span class="bz-rolepill">${esc(roleLabel)}</span>
      </div>
      ${s.role === "team" ? `<button class="link-btn" type="button" data-action="leave">Leave room</button>` : ""}
    </div>${html}`;
  if (keep) view.querySelector(keep)?.focus({ preventScroll: true });
  tick();
}

/* ---------------------------------------------------------------- actions */

function handleAction(action, data) {
  const s = B.state;
  if (action === "copy-code" || action === "copy-invite") {
    const code = s?.code ?? B.code;
    if (code) copyText(inviteText(code));
    return;
  }
  if (!s) return;
  switch (action) {
    case "start":
      send({ type: "start" });
      break;
    case "open":
      send({ type: "open" });
      break;
    case "judge":
      send({ type: "judge", correct: data.correct === "1" });
      break;
    case "reveal":
      send({ type: "reveal" });
      break;
    case "next":
      send({ type: "next" });
      break;
    case "end":
      send({ type: "end" });
      break;
    case "rematch":
      send({ type: "rematch" });
      break;
    case "close":
      send({ type: "close" });
      break;
    case "kick":
      if (data.team) send({ type: "kick", teamId: data.team });
      break;
    case "leave":
      leaveRoom();
      break;
    case "buzz":
      if (data.member) buzz(data.member);
      break;
    default:
      break;
  }
}

function leaveRoom() {
  const s = B.state;
  if (s?.role === "team") {
    send({ type: "leave" });
  }
  leaveLocally("");
}

function buzz(memberId) {
  const s = B.state;
  if (!s || !s.you || B.buzzSent) return;
  if (!s.eligibleTeamIds.includes(s.you.teamId)) return;
  B.buzzSent = memberId;
  beep("buzz");
  send({ type: "buzz", memberId });
  renderRoom();
  window.setTimeout(() => {
    if (B.buzzSent === memberId) {
      B.buzzSent = null;
      renderRoom();
    }
  }, 900);
}

/* ------------------------------------------------------------------ forms */

function addMemberRow() {
  const wrap = $("#bz-members");
  if (wrap.children.length >= 4) {
    toast("A team can have up to 4 members.");
    return;
  }
  const row = document.createElement("div");
  row.className = "bz-member-row";
  const input = document.createElement("input");
  input.className = "text-input";
  input.name = "member";
  input.type = "text";
  input.maxLength = 18;
  input.placeholder = "Member name";
  input.spellcheck = false;
  input.setAttribute("aria-label", `Member ${wrap.children.length + 1} name`);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn bz-remove-member";
  remove.setAttribute("aria-label", "Remove member");
  remove.textContent = "×";
  remove.addEventListener("click", () => {
    row.remove();
    renumberMembers();
    updateAddButton();
  });
  row.append(input, remove);
  wrap.append(row);
  updateAddButton();
  input.focus();
}

function renumberMembers() {
  [...$("#bz-members").children].forEach((row, i) => {
    const input = row.querySelector("input");
    if (input) input.setAttribute("aria-label", `Member ${i + 1} name`);
  });
}

function updateAddButton() {
  $("#bz-add-member").hidden = $("#bz-members").children.length >= 4;
}

function bindSegmented(selector) {
  for (const button of document.querySelectorAll(selector)) {
    button.addEventListener("click", () => {
      const group = button.parentElement;
      if (!group) return;
      for (const other of group.querySelectorAll(".seg")) {
        const active = other === button;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-checked", String(active));
      }
    });
  }
}

function bindEvents() {
  bindSegmented("[data-bz-level]");
  bindSegmented("[data-bz-count]");

  $("#bz-sound").addEventListener("click", () => {
    B.sound = !B.sound;
    writeSound(B.sound);
    renderSoundButton();
    if (B.sound) beep("ok");
  });

  $("#bz-add-member").addEventListener("click", addMemberRow);

  $("#bz-code-input").addEventListener("input", (event) => {
    const input = event.target;
    const clean = input.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
    if (input.value !== clean) input.value = clean;
  });

  $("#create-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!liveRoomsOff()) clearFormError();
    else return;
    const level = $(".seg.is-active[data-bz-level]")?.dataset.bzLevel ?? "middle";
    const count = Number($(".seg.is-active[data-bz-count]")?.dataset.bzCount ?? 10);
    const bonuses = $("#bz-bonuses").checked;
    send({ type: "create", level, count, bonuses });
  });

  $("#join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (liveRoomsOff()) return;
    clearFormError();
    const code = $("#bz-code-input").value.trim().toUpperCase();
    if (code.length !== 4) {
      showFormError("Type the 4-letter room code.");
      $("#bz-code-input").focus();
      return;
    }
    const teamName = $("#bz-team-input").value.trim();
    if (!teamName) {
      showFormError("Type a team name.");
      $("#bz-team-input").focus();
      return;
    }
    const members = [...$("#bz-members").querySelectorAll("input")]
      .map((input) => input.value.trim())
      .filter(Boolean);
    if (!members.length) {
      showFormError("Add at least one member name. One member plays as an individual.");
      $("#bz-members input")?.focus();
      return;
    }
    send({ type: "join", code, teamName, members });
  });

  $("#bz-view").addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    handleAction(target.dataset.action, target.dataset);
  });
}

/* ------------------------------------------------------------------- boot */

function liveRoomsOff() {
  return Boolean($("#bz-cloud-note") && !$("#bz-cloud-note").hidden);
}

/** A hosted Sites copy serves solo practice only; live rooms need the Bun server. */
async function checkHosting() {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) return;
    const config = await res.json();
    if (!config || config.buzzer !== false) return;
    const note = $("#bz-cloud-note");
    if (note) note.hidden = false;
    for (const id of ["#bz-create-btn", "#bz-join-btn"]) {
      const button = $(id);
      if (button) button.disabled = true;
    }
    const footer = $("#bz-footer-note");
    if (footer) {
      footer.textContent =
        "Live buzzer rooms need the local Toss-Up server. Solo practice, AI checks and saved runs work on this hosted copy.";
    }
  } catch {
    /* No config route: keep the forms; the socket check reports connection errors. */
  }
}

function boot() {
  renderSoundButton();
  bindEvents();
  updateAddButton();
  checkHosting();

  const params = new URLSearchParams(location.search);
  const room = (params.get("room") ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  if (room && $("#bz-code-input")) {
    $("#bz-code-input").value = room;
    window.setTimeout(() => $("#bz-team-input")?.focus(), 80);
  }

  const session = readSession();
  if (session?.code && session?.token) {
    B.code = session.code;
    B.token = session.token;
    connect();
  }
}

boot();
