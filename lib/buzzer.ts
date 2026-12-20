import type { ServerWebSocket } from "bun";
import { QUESTIONS, type Question } from "./questions";
import { displayAnswer } from "./grade";

/**
 * Live Science Bowl buzzer rooms.
 *
 * Rules follow the DOE National Science Bowl:
 * - Toss-up: +4 for a correct answer, -4 for a wrong answer.
 * - A player who buzzes has 5 seconds to answer aloud. The reader marks it.
 * - After a wrong answer, each other team gets one steal chance: 5 seconds to
 *   buzz and 5 seconds to answer. A wrong steal costs 0 points.
 * - A correct toss-up earns a bonus for the same team only: +10, 20 seconds,
 *   no penalty for a wrong answer. The bonus uses the toss-up subject when the
 *   bank has one.
 * - 2 to 4 teams, 1 to 4 members per team. One member plays as an individual.
 */

export type BuzzerRole = "host" | "team";
export type BuzzerPhase =
  | "lobby"
  | "ready"
  | "question"
  | "buzzed"
  | "steal"
  | "bonus"
  | "reveal"
  | "ended";
export type BuzzerLevel = "middle" | "high" | "both";

export type WsData = {
  roomCode: string | null;
  role: BuzzerRole | null;
  teamId: string | null;
};

type Socket = ServerWebSocket<WsData>;

type Member = { id: string; name: string; buzzes: number; correct: number; wrong: number };

type Team = {
  id: string;
  name: string;
  token: string;
  score: number;
  members: Member[];
  sockets: Set<Socket>;
};

type Buzz = {
  teamId: string;
  teamName: string;
  memberId: string;
  memberName: string;
  steal: boolean;
};

type JudgeResult = {
  outcome: "correct" | "wrong" | "timeout";
  teamId: string | null;
  teamName: string | null;
  memberName: string | null;
  points: number;
  steal: boolean;
};

type BonusResult = { correct: boolean; teamId: string; teamName: string; points: number };

/** One wrong toss-up or steal answer in the current question. */
type Attempt = {
  teamId: string;
  teamName: string;
  memberName: string;
  points: number;
  steal: boolean;
};

type Room = {
  code: string;
  hostToken: string;
  hostSockets: Set<Socket>;
  teams: Team[];
  nextTeamNum: number;
  phase: BuzzerPhase;
  level: BuzzerLevel;
  count: number;
  bonuses: boolean;
  queue: Question[];
  bonusQueue: (Question | null)[];
  bonusUsed: Set<string>;
  index: number;
  buzz: Buzz | null;
  tried: string[];
  attempts: Attempt[];
  tossupWinner: string | null;
  result: JudgeResult | null;
  bonusResult: BonusResult | null;
  deadline: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  pausedLeft: number | null;
  touched: number;
};

/** Time on screen from the question to the buzz (read time + NSB's 5 seconds). */
export const BUZZ_MS = 15_000;
/** NSB: 5 seconds to answer after a buzz. */
export const ANSWER_MS = 5_000;
/** NSB: the other team has 5 seconds to buzz after a wrong answer. */
export const STEAL_BUZZ_MS = 5_000;
/** NSB: 20 seconds for a bonus question. */
export const BONUS_MS = 20_000;

const MAX_TEAMS = 4;
const MAX_MEMBERS = 4;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function send(ws: Socket, data: unknown): void {
  try {
    ws.send(JSON.stringify(data));
  } catch {
    /* socket already closed */
  }
}

function sendError(ws: Socket, message: string): void {
  send(ws, { type: "error", message });
}

function cleanName(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function shuffle<T>(list: T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function pickRandom<T>(list: T[]): T | undefined {
  return list.length ? list[Math.floor(Math.random() * list.length)] : undefined;
}

function publicQuestion(q: Question) {
  return {
    id: q.id,
    level: q.level,
    subject: q.subject,
    kind: q.kind ?? "tossup",
    format: q.format,
    prompt: q.prompt,
    choices: Array.isArray(q.choices) ? q.choices : null,
  };
}

function fullQuestion(q: Question) {
  return {
    ...publicQuestion(q),
    answer: displayAnswer(q),
    steps: q.steps,
    source: q.source,
  };
}

export class BuzzerHub {
  private rooms = new Map<string, Room>();
  private tokens = new Map<
    string,
    { code: string; role: BuzzerRole; teamId: string | null }
  >();

  readonly websocket = {
    idleTimeout: 960,
    sendPings: true,
    open: (_ws: Socket) => {
      /* The client sends create, join or resume first. */
    },
    message: (ws: Socket, raw: string | Buffer) => this.onMessage(ws, raw),
    close: (ws: Socket) => this.detach(ws),
  };

  constructor() {
    const sweeper = setInterval(() => this.sweep(), 5 * 60_000);
    (sweeper as { unref?: () => void }).unref?.();
  }

  /* ---------------------------------------------------------------- socket */

  private onMessage(ws: Socket, raw: string | Buffer): void {
    let msg: Record<string, unknown>;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (text.length > 8_000) return;
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      sendError(ws, "Bad message.");
      return;
    }
    try {
      this.handle(ws, msg);
    } catch (err) {
      console.error("Buzzer error:", err);
      sendError(ws, "Something went wrong in the buzzer.");
    }
  }

  private detach(ws: Socket): void {
    const code = ws.data.roomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    const role = ws.data.role;
    const teamId = ws.data.teamId;
    ws.data.roomCode = null;
    ws.data.role = null;
    ws.data.teamId = null;
    if (!room) return;

    if (role === "host") {
      room.hostSockets.delete(ws);
      if (room.hostSockets.size === 0) this.pauseHost(room);
      this.broadcast(room);
      return;
    }
    const team = teamId ? room.teams.find((t) => t.id === teamId) : undefined;
    if (!team) return;
    team.sockets.delete(ws);
    this.broadcast(room);
  }

  /* --------------------------------------------------------------- routing */

  private handle(ws: Socket, msg: Record<string, unknown>): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "create") return this.createRoom(ws, msg);
    if (type === "join") return this.joinRoom(ws, msg);
    if (type === "resume") return this.resumeRoom(ws, msg);

    const room = ws.data.roomCode ? this.rooms.get(ws.data.roomCode) : undefined;
    if (!room) {
      if (type !== "leave") sendError(ws, "Your room is gone. Create or join a new room.");
      return;
    }
    room.touched = Date.now();
    switch (type) {
      case "leave":
        return this.leaveRoom(ws, room);
      case "kick":
        return this.kickTeam(ws, room, msg);
      case "start":
        return this.startMatch(ws, room);
      case "open":
        return this.openQuestion(ws, room);
      case "buzz":
        return this.buzz(ws, room, msg);
      case "judge":
        return this.judge(ws, room, msg);
      case "reveal":
        return this.revealEarly(ws, room);
      case "next":
        return this.nextQuestion(ws, room);
      case "end":
        return this.endMatchByHost(ws, room);
      case "rematch":
        return this.rematch(ws, room);
      case "close":
        return this.closeRoomByHost(ws, room);
      default:
        sendError(ws, "Unknown action.");
    }
  }

  /* -------------------------------------------------------- room lifecycle */

  private newCode(): string {
    for (let tries = 0; tries < 500; tries += 1) {
      let code = "";
      for (let i = 0; i < 4; i += 1) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error("Could not make a room code.");
  }

  private createRoom(ws: Socket, msg: Record<string, unknown>): void {
    if (ws.data.roomCode) {
      sendError(ws, "You are already in a room.");
      return;
    }
    const levelRaw = msg.level;
    const level: BuzzerLevel =
      levelRaw === "high" || levelRaw === "both" ? levelRaw : "middle";
    const countRaw = Number(msg.count);
    const count = Number.isInteger(countRaw) ? Math.min(20, Math.max(1, countRaw)) : 10;
    const bonuses = msg.bonuses !== false;

    const code = this.newCode();
    const hostToken = crypto.randomUUID();
    const room: Room = {
      code,
      hostToken,
      hostSockets: new Set([ws]),
      teams: [],
      nextTeamNum: 1,
      phase: "lobby",
      level,
      count,
      bonuses,
      queue: [],
      bonusQueue: [],
      bonusUsed: new Set(),
      index: 0,
      buzz: null,
      tried: [],
      attempts: [],
      tossupWinner: null,
      result: null,
      bonusResult: null,
      deadline: null,
      timer: null,
      pausedLeft: null,
      touched: Date.now(),
    };
    this.rooms.set(code, room);
    this.tokens.set(hostToken, { code, role: "host", teamId: null });
    ws.data.roomCode = code;
    ws.data.role = "host";
    ws.data.teamId = null;
    send(ws, { type: "welcome", role: "host", code, token: hostToken, teamId: null });
    this.broadcast(room);
  }

  private joinRoom(ws: Socket, msg: Record<string, unknown>): void {
    if (ws.data.roomCode) {
      sendError(ws, "You are already in a room.");
      return;
    }
    const code = String(msg.code ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 4);
    const room = this.rooms.get(code);
    if (!room) {
      sendError(ws, "No room has that code. Check the code and try again.");
      return;
    }
    if (room.phase !== "lobby") {
      sendError(ws, "That match has already started. Ask the reader for a new room.");
      return;
    }
    if (room.teams.length >= MAX_TEAMS) {
      sendError(ws, "This room already has 4 teams. The limit is 4.");
      return;
    }

    const teamName = cleanName(msg.teamName, 24);
    if (!teamName) {
      sendError(ws, "Type a team name.");
      return;
    }
    if (room.teams.some((t) => t.name.toLowerCase() === teamName.toLowerCase())) {
      sendError(ws, "That team name is already in the room. Pick another.");
      return;
    }
    const rawMembers = Array.isArray(msg.members) ? msg.members : [];
    const names = rawMembers.map((m) => cleanName(m, 18)).filter(Boolean);
    if (names.length < 1) {
      sendError(ws, "Add at least one team member. One member is fine.");
      return;
    }
    if (names.length > MAX_MEMBERS) {
      sendError(ws, "A team can have up to 4 members.");
      return;
    }
    const lowered = names.map((n) => n.toLowerCase());
    if (new Set(lowered).size !== lowered.length) {
      sendError(ws, "Each team member needs a different name.");
      return;
    }

    const team: Team = {
      id: `t${room.nextTeamNum}`,
      name: teamName,
      token: crypto.randomUUID(),
      score: 0,
      members: names.map((name, i) => ({
        id: `m${i + 1}`,
        name,
        buzzes: 0,
        correct: 0,
        wrong: 0,
      })),
      sockets: new Set([ws]),
    };
    room.nextTeamNum += 1;
    room.teams.push(team);
    this.tokens.set(team.token, { code: room.code, role: "team", teamId: team.id });
    ws.data.roomCode = room.code;
    ws.data.role = "team";
    ws.data.teamId = team.id;
    send(ws, {
      type: "welcome",
      role: "team",
      code: room.code,
      token: team.token,
      teamId: team.id,
      teamName: team.name,
    });
    this.broadcast(room);
  }

  private resumeRoom(ws: Socket, msg: Record<string, unknown>): void {
    const token = typeof msg.token === "string" ? msg.token : "";
    const entry = token ? this.tokens.get(token) : undefined;
    const room = entry ? this.rooms.get(entry.code) : undefined;
    if (!entry || !room) {
      sendError(ws, "That room is closed. Create or join a new room.");
      return;
    }
    if (ws.data.roomCode) this.detach(ws);

    ws.data.roomCode = room.code;
    ws.data.role = entry.role;
    ws.data.teamId = entry.teamId;
    room.touched = Date.now();

    if (entry.role === "host") {
      room.hostSockets.add(ws);
      send(ws, { type: "welcome", role: "host", code: room.code, token, teamId: null });
      if (room.pausedLeft != null) {
        this.arm(room, Math.max(400, room.pausedLeft));
      }
      this.broadcast(room);
      return;
    }

    const team = room.teams.find((t) => t.id === entry.teamId && t.token === token);
    if (!team) {
      sendError(ws, "This team is no longer in the room.");
      return;
    }
    team.sockets.add(ws);
    send(ws, {
      type: "welcome",
      role: "team",
      code: room.code,
      token,
      teamId: team.id,
      teamName: team.name,
    });
    this.broadcast(room);
  }

  private leaveRoom(ws: Socket, room: Room): void {
    if (ws.data.role !== "team") return;
    const team = ws.data.teamId ? room.teams.find((t) => t.id === ws.data.teamId) : undefined;
    if (!team) return;

    if (room.phase === "lobby") {
      room.teams = room.teams.filter((t) => t.id !== team.id);
      this.tokens.delete(team.token);
      for (const sock of [...team.sockets]) {
        sock.data.roomCode = null;
        sock.data.role = null;
        sock.data.teamId = null;
      }
      team.sockets.clear();
      send(ws, { type: "left" });
      ws.data.roomCode = null;
      ws.data.role = null;
      ws.data.teamId = null;
      this.broadcast(room);
      return;
    }

    // Mid-match: this device leaves. The team keeps its slot and can resume later.
    team.sockets.delete(ws);
    send(ws, { type: "left" });
    ws.data.roomCode = null;
    ws.data.role = null;
    ws.data.teamId = null;
    this.broadcast(room);
  }

  private kickTeam(ws: Socket, room: Room, msg: Record<string, unknown>): void {
    if (ws.data.role !== "host" || room.phase !== "lobby") return;
    const teamId = typeof msg.teamId === "string" ? msg.teamId : "";
    const team = room.teams.find((t) => t.id === teamId);
    if (!team) return;
    room.teams = room.teams.filter((t) => t.id !== team.id);
    this.tokens.delete(team.token);
    for (const sock of [...team.sockets]) {
      sock.data.roomCode = null;
      sock.data.role = null;
      sock.data.teamId = null;
      send(sock, { type: "kicked" });
    }
    team.sockets.clear();
    this.broadcast(room);
  }

  private closeRoomByHost(ws: Socket, room: Room): void {
    if (ws.data.role !== "host") return;
    this.closeRoom(room);
  }

  private closeRoom(room: Room): void {
    this.clearTimer(room);
    const sockets: Socket[] = [...room.hostSockets];
    this.tokens.delete(room.hostToken);
    for (const team of room.teams) {
      this.tokens.delete(team.token);
      sockets.push(...team.sockets);
    }
    this.rooms.delete(room.code);
    room.hostSockets.clear();
    for (const team of room.teams) team.sockets.clear();
    for (const sock of sockets) {
      sock.data.roomCode = null;
      sock.data.role = null;
      sock.data.teamId = null;
      send(sock, { type: "closed" });
    }
  }

  private sweep(): void {
    const cutoff = Date.now() - 3 * 60 * 60_000;
    for (const room of [...this.rooms.values()]) {
      if (room.touched < cutoff) this.closeRoom(room);
    }
  }

  /* ----------------------------------------------------------- match flow */

  private buildQueue(room: Room): void {
    const pool = QUESTIONS.filter(
      (q) =>
        (q.kind ?? "tossup") === "tossup" &&
        (room.level === "both" || q.level === room.level),
    );
    room.queue = shuffle(pool).slice(0, Math.min(room.count, pool.length));
    room.bonusUsed.clear();
    room.bonusQueue = room.queue.map((q) => (room.bonuses ? this.pickBonus(room, q) : null));
  }

  /**
   * NSB: the bonus is always in the toss-up category. Keep that rule first:
   * an unused same-subject bonus, then a repeated same-subject bonus, then any
   * unused bonus, then any bonus. The bank has 6 bonus items per division, so a
   * long match or a repeated subject reuses a bonus item.
   */
  private pickBonus(room: Room, tossup: Question): Question | null {
    const pool = QUESTIONS.filter((q) => q.kind === "bonus" && q.level === tossup.level);
    if (!pool.length) return null;
    const same = pool.filter((q) => q.subject === tossup.subject);
    const freshSame = same.filter((q) => !room.bonusUsed.has(q.id));
    const freshAny = pool.filter((q) => !room.bonusUsed.has(q.id));
    const pick = pickRandom(freshSame) ?? pickRandom(same) ?? pickRandom(freshAny) ?? pickRandom(pool);
    if (!pick) return null;
    room.bonusUsed.add(pick.id);
    return pick;
  }

  private resetTeams(room: Room): void {
    for (const team of room.teams) {
      team.score = 0;
      for (const m of team.members) {
        m.buzzes = 0;
        m.correct = 0;
        m.wrong = 0;
      }
    }
  }

  private startMatch(ws: Socket, room: Room): void {
    if (ws.data.role !== "host" || room.phase !== "lobby") return;
    if (room.teams.length < 2) {
      sendError(ws, "At least 2 teams must join before the match starts.");
      return;
    }
    if (room.teams.length > MAX_TEAMS) {
      sendError(ws, "A match allows up to 4 teams.");
      return;
    }
    this.resetTeams(room);
    this.buildQueue(room);
    if (!room.queue.length) {
      sendError(ws, "No toss-up questions match this division.");
      return;
    }
    this.beginQuestion(room, 0);
    this.broadcast(room);
  }

  private beginQuestion(room: Room, index: number): void {
    this.clearTimer(room);
    room.index = index;
    room.phase = "ready";
    room.buzz = null;
    room.tried = [];
    room.attempts = [];
    room.tossupWinner = null;
    room.result = null;
    room.bonusResult = null;
    room.deadline = null;
    room.pausedLeft = null;
    room.touched = Date.now();
  }

  private openQuestion(ws: Socket, room: Room): void {
    if (ws.data.role !== "host" || room.phase !== "ready") return;
    room.phase = "question";
    this.arm(room, BUZZ_MS);
    this.broadcast(room);
  }

  private buzz(ws: Socket, room: Room, msg: Record<string, unknown>): void {
    if (ws.data.role !== "team" || !ws.data.teamId) return;
    if (room.pausedLeft != null) return;
    if (room.phase !== "question" && room.phase !== "steal") return;
    if (room.buzz) return;
    const team = room.teams.find((t) => t.id === ws.data.teamId);
    if (!team) return;
    if (room.tried.includes(team.id)) return;
    const memberId = typeof msg.memberId === "string" ? msg.memberId : "";
    const member = team.members.find((m) => m.id === memberId);
    if (!member) {
      sendError(ws, "That member is not on this team.");
      return;
    }

    const steal = room.phase === "steal";
    room.buzz = {
      teamId: team.id,
      teamName: team.name,
      memberId: member.id,
      memberName: member.name,
      steal,
    };
    member.buzzes += 1;
    room.phase = "buzzed";
    this.arm(room, ANSWER_MS);
    this.broadcast(room);
  }

  private judge(ws: Socket, room: Room, msg: Record<string, unknown>): void {
    if (ws.data.role !== "host") return;
    const correct = msg.correct === true;
    if (room.phase === "buzzed") {
      this.applyTossupJudge(room, correct);
      this.broadcast(room);
      return;
    }
    if (room.phase === "bonus") {
      this.applyBonusJudge(room, correct);
      this.broadcast(room);
    }
  }

  private applyTossupJudge(room: Room, correct: boolean): void {
    const buzz = room.buzz;
    const team = buzz ? room.teams.find((t) => t.id === buzz.teamId) : undefined;
    if (!buzz || !team) {
      this.clearTimer(room);
      room.deadline = null;
      room.phase = "reveal";
      return;
    }
    const member = team.members.find((m) => m.id === buzz.memberId);
    const wasSteal = buzz.steal;

    if (correct) {
      team.score += 4;
      if (member) member.correct += 1;
      room.tossupWinner = team.id;
      room.result = {
        outcome: "correct",
        teamId: team.id,
        teamName: team.name,
        memberName: buzz.memberName,
        points: 4,
        steal: wasSteal,
      };
      const bonus = room.bonuses ? room.bonusQueue[room.index] ?? null : null;
      if (bonus) {
        room.phase = "bonus";
        this.arm(room, BONUS_MS);
      } else {
        this.clearTimer(room);
        room.deadline = null;
        room.phase = "reveal";
      }
      return;
    }

    if (member) member.wrong += 1;
    if (!room.tried.includes(team.id)) room.tried.push(team.id);
    const points = wasSteal ? 0 : -4;
    if (!wasSteal) team.score -= 4;
    room.result = {
      outcome: "wrong",
      teamId: team.id,
      teamName: team.name,
      memberName: buzz.memberName,
      points,
      steal: wasSteal,
    };
    room.attempts.push({
      teamId: team.id,
      teamName: team.name,
      memberName: buzz.memberName,
      points,
      steal: wasSteal,
    });
    room.buzz = null;
    const remaining = room.teams.filter((t) => !room.tried.includes(t.id));
    if (remaining.length > 0) {
      room.phase = "steal";
      this.arm(room, STEAL_BUZZ_MS);
    } else {
      this.clearTimer(room);
      room.deadline = null;
      room.phase = "reveal";
    }
  }

  private applyBonusJudge(room: Room, correct: boolean): void {
    const team = room.teams.find((t) => t.id === room.tossupWinner);
    this.clearTimer(room);
    room.deadline = null;
    room.phase = "reveal";
    if (!team) return;
    if (correct) team.score += 10;
    room.bonusResult = {
      correct,
      teamId: team.id,
      teamName: team.name,
      points: correct ? 10 : 0,
    };
  }

  /** Host ends the question early: skip the read, the buzz window or the steal window. */
  private revealEarly(ws: Socket, room: Room): void {
    if (ws.data.role !== "host") return;
    if (room.phase !== "ready" && room.phase !== "question" && room.phase !== "steal") {
      return;
    }
    this.clearTimer(room);
    room.deadline = null;
    if (room.phase === "question" || room.phase === "ready") {
      if (!room.result) {
        room.result = {
          outcome: "timeout",
          teamId: null,
          teamName: null,
          memberName: null,
          points: 0,
          steal: false,
        };
      }
    }
    room.buzz = null;
    room.phase = "reveal";
    this.broadcast(room);
  }

  private nextQuestion(ws: Socket, room: Room): void {
    if (ws.data.role !== "host" || room.phase !== "reveal") return;
    if (room.index + 1 >= room.queue.length) {
      this.endMatch(room);
    } else {
      this.beginQuestion(room, room.index + 1);
    }
    this.broadcast(room);
  }

  private endMatch(room: Room): void {
    this.clearTimer(room);
    room.phase = "ended";
    room.deadline = null;
    room.pausedLeft = null;
    room.buzz = null;
    room.touched = Date.now();
  }

  private endMatchByHost(ws: Socket, room: Room): void {
    if (ws.data.role !== "host") return;
    if (room.phase === "lobby" || room.phase === "ended") return;
    this.endMatch(room);
    this.broadcast(room);
  }

  private rematch(ws: Socket, room: Room): void {
    if (ws.data.role !== "host" || room.phase !== "ended") return;
    this.clearTimer(room);
    room.phase = "lobby";
    room.queue = [];
    room.bonusQueue = [];
    room.bonusUsed.clear();
    room.index = 0;
    room.buzz = null;
    room.tried = [];
    room.attempts = [];
    room.tossupWinner = null;
    room.result = null;
    room.bonusResult = null;
    room.deadline = null;
    room.pausedLeft = null;
    this.resetTeams(room);
    this.broadcast(room);
  }

  /* ---------------------------------------------------------------- timers */

  private clearTimer(room: Room): void {
    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
  }

  private arm(room: Room, ms: number): void {
    this.clearTimer(room);
    room.pausedLeft = null;
    room.deadline = Date.now() + ms;
    room.timer = setTimeout(() => {
      room.timer = null;
      this.onTimeout(room);
    }, ms);
  }

  /** The reader's device dropped. Freeze the clock and wait for the same tab to resume. */
  private pauseHost(room: Room): void {
    if (room.deadline != null) {
      room.pausedLeft = Math.max(0, room.deadline - Date.now());
      room.deadline = null;
      this.clearTimer(room);
    }
  }

  private onTimeout(room: Room): void {
    if (!this.rooms.has(room.code)) return;
    if (room.deadline == null) return;
    if (room.hostSockets.size === 0) {
      this.pauseHost(room);
      this.broadcast(room);
      return;
    }
    switch (room.phase) {
      case "question":
        this.clearTimer(room);
        room.deadline = null;
        room.phase = "reveal";
        room.buzz = null;
        room.result = {
          outcome: "timeout",
          teamId: null,
          teamName: null,
          memberName: null,
          points: 0,
          steal: false,
        };
        break;
      case "steal":
        this.clearTimer(room);
        room.deadline = null;
        room.phase = "reveal";
        room.buzz = null;
        break;
      case "buzzed":
      case "bonus":
        // NSB: the timekeeper calls "Time!"; the moderator still rules the answer.
        // Keep the phase and the past deadline so devices show "Time!" until the reader marks it.
        this.clearTimer(room);
        break;
      default:
        this.clearTimer(room);
        room.deadline = null;
        break;
    }
    this.broadcast(room);
  }

  /* ----------------------------------------------------------------- state */

  private eligibleTeamIds(room: Room): string[] {
    if (room.pausedLeft != null || room.hostSockets.size === 0) return [];
    if (room.phase === "question") return room.teams.map((t) => t.id);
    if (room.phase === "steal") {
      return room.teams.filter((t) => !room.tried.includes(t.id)).map((t) => t.id);
    }
    return [];
  }

  private stateFor(room: Room, role: BuzzerRole, teamId: string | null) {
    const now = Date.now();
    const inQuestion = room.phase !== "lobby" && room.phase !== "ended";
    const tossup = inQuestion ? room.queue[room.index] ?? null : null;
    const bonus = inQuestion ? room.bonusQueue[room.index] ?? null : null;
    const eligible = this.eligibleTeamIds(room);

    let questionView: unknown = null;
    let bonusView: unknown = null;
    if (tossup) {
      if (role === "host") {
        questionView = fullQuestion(tossup);
      } else if (room.phase === "ready") {
        // Teams hear the subject and type first, like a real Science Bowl round.
        questionView = {
          id: tossup.id,
          level: tossup.level,
          subject: tossup.subject,
          kind: "tossup",
          format: tossup.format,
          prompt: null,
          choices: null,
        };
      } else if (room.phase === "reveal") {
        questionView = fullQuestion(tossup);
      } else {
        questionView = publicQuestion(tossup);
      }
    }
    if (bonus) {
      if (room.phase === "bonus") {
        bonusView = role === "host" ? fullQuestion(bonus) : publicQuestion(bonus);
      } else if (room.phase === "reveal") {
        // Only show the bonus answer when a team actually played the bonus.
        if (room.tossupWinner) bonusView = fullQuestion(bonus);
      } else if (role === "host") {
        bonusView = fullQuestion(bonus);
      }
    }

    const youTeam =
      role === "team" && teamId ? room.teams.find((t) => t.id === teamId) : undefined;

    return {
      type: "state",
      timing: {
        buzzMs: BUZZ_MS,
        answerMs: ANSWER_MS,
        stealMs: STEAL_BUZZ_MS,
        bonusMs: BONUS_MS,
      },
      role,
      code: room.code,
      phase: room.phase,
      now,
      deadline: room.deadline,
      paused: room.pausedLeft != null,
      level: room.level,
      count: room.count,
      bonuses: room.bonuses,
      index: room.index,
      total: room.queue.length,
      teams: room.teams.map((t) => ({
        id: t.id,
        name: t.name,
        score: t.score,
        connected: t.sockets.size > 0,
        members: t.members.map((m) => ({
          id: m.id,
          name: m.name,
          buzzes: m.buzzes,
          correct: m.correct,
          wrong: m.wrong,
        })),
      })),
      eligibleTeamIds: eligible,
      question: questionView,
      bonusQuestion: bonusView,
      buzz: room.buzz,
      tried: room.tried,
      attempts: room.attempts,
      tossupWinner: room.tossupWinner,
      result: room.result,
      bonusResult: room.bonusResult,
      you: youTeam ? { teamId: youTeam.id, teamName: youTeam.name } : null,
    };
  }

  private broadcast(room: Room): void {
    if (!this.rooms.has(room.code)) return;
    room.touched = Date.now();
    const hostText = JSON.stringify(this.stateFor(room, "host", null));
    for (const sock of room.hostSockets) {
      try {
        sock.send(hostText);
      } catch {
        /* closed socket */
      }
    }
    for (const team of room.teams) {
      if (!team.sockets.size) continue;
      const text = JSON.stringify(this.stateFor(room, "team", team.id));
      for (const sock of team.sockets) {
        try {
          sock.send(text);
        } catch {
          /* closed socket */
        }
      }
    }
  }
}
