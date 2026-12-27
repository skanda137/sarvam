// One family room: its players, stories, draw, calls, claims and replies.

import { DurableObject } from "cloudflare:workers";
import {
  claimIsValid,
  makeDraw,
  makeTicket,
  MAX_STORIES,
  MIN_STORIES,
  PRIZES,
  type Prize,
  type Ticket,
} from "./engine.ts";
import type { Env } from "./index.ts";
import { LANGS, privacyRisk, SarvamError, subtitles, suggestNumber, transcribe, type Lang } from "./sarvam.ts";

const DAY = 86_400_000;
const KEEP_DAYS = 7;
const LEAD_MS = 1_000; // Gives every phone time to receive a call before it plays.
const STORY_SECONDS = 30;
const REPLY_SECONDS = 15;
const MAX_REPLIES_PER_STORY = 8;
const MAX_PLAYERS = 40;
const RISK_LIMIT = 0.5;
const BYTES_PER_SECOND = 32_000; // 16 kHz, 16-bit, mono
const WAV_HEADER = 44;

type Status = "lobby" | "playing" | "paused" | "story" | "finished";

type Player = { id: string; token: string; name: string; lang: Lang; organiser: number; ticket: string | null };

type Clip = {
  id: string;
  kind: "story" | "reply";
  parent: string | null;
  speaker: string;
  number: number | null;
  suggested: number | null;
  transcript: string | null;
  spoken: string | null;
  risk: number | null;
  confirmed: number;
  played_round: number;
  round: number;
};

const CLIP_COLUMNS =
  "id, kind, parent, speaker, number, suggested, transcript, spoken, risk, confirmed, played_round, round";

class Refusal extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class Room extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.createTables();
  }

  private createTables(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, name TEXT NOT NULL, lang TEXT NOT NULL,
        organiser INTEGER NOT NULL, ticket TEXT);
      CREATE TABLE IF NOT EXISTS clips (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent TEXT, speaker TEXT NOT NULL, number INTEGER,
        suggested INTEGER, transcript TEXT, spoken TEXT, risk REAL, confirmed INTEGER NOT NULL DEFAULT 0,
        played_round INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL, audio BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS subs (clip TEXT, lang TEXT, text TEXT NOT NULL, PRIMARY KEY (clip, lang));
      CREATE TABLE IF NOT EXISTS wins (prize TEXT, player TEXT, at_call INTEGER NOT NULL, PRIMARY KEY (prize, player));
    `);
  }

  // ---------- storage helpers ----------

  private get<T>(key: string): T {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key).toArray()[0];
    if (!row) throw new Refusal("This room does not exist, or its 7 days are over.", 404);
    return JSON.parse(row.v) as T;
  }

  private set(key: string, value: unknown): void {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", key, JSON.stringify(value));
  }

  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM meta WHERE k = 'code'").toArray().length > 0;
  }

  private players(): Player[] {
    return this.sql.exec<Player>("SELECT * FROM players ORDER BY rowid").toArray();
  }

  private playerByToken(token: string): Player {
    const player = this.sql.exec<Player>("SELECT * FROM players WHERE token = ?", token).toArray()[0];
    if (!player) throw new Refusal("You are not in this room. Join again with the link.", 401);
    return player;
  }

  private clip(id: string): Clip {
    const clip = this.sql.exec<Clip>(`SELECT ${CLIP_COLUMNS} FROM clips WHERE id = ?`, id).toArray()[0];
    if (!clip) throw new Refusal("That recording has been removed.", 404);
    return clip;
  }

  private clips(where: string, ...values: SqlStorageValue[]): Clip[] {
    return this.sql.exec<Clip>(`SELECT ${CLIP_COLUMNS} FROM clips WHERE ${where} ORDER BY rowid`, ...values).toArray();
  }

  private called(): number[] {
    return this.get<number[]>("draw").slice(0, this.get<number>("count"));
  }

  // ---------- views sent to phones ----------

  private clipView(clip: Clip) {
    const subs = this.sql.exec<{ lang: Lang; text: string }>("SELECT lang, text FROM subs WHERE clip = ?", clip.id);
    return {
      id: clip.id,
      kind: clip.kind,
      parent: clip.parent,
      speaker: clip.speaker,
      number: clip.number,
      subs: Object.fromEntries(subs.toArray().map((s) => [s.lang, s.text])),
    };
  }

  private setupView(clip: Clip) {
    return {
      ...this.clipView(clip),
      transcript: clip.transcript,
      suggested: clip.suggested,
      askAgain: clip.risk !== null && clip.risk >= RISK_LIMIT,
      confirmed: clip.confirmed === 1,
    };
  }

  private winsView() {
    const names = new Map(this.players().map((p) => [p.id, p.name]));
    const wins: Partial<Record<Prize, string[]>> = {};
    for (const win of this.sql.exec<{ prize: Prize; player: string }>("SELECT prize, player FROM wins ORDER BY rowid")) {
      (wins[win.prize] ??= []).push(names.get(win.player)!);
    }
    return wins;
  }

  /** Stories that have been heard, with their replies. Unheard ones stay a surprise. */
  private keepsakeView() {
    return this.clips("kind = 'story' AND played_round > 0").map((story) => ({
      ...this.clipView(story),
      replies: this.clips("kind = 'reply' AND parent = ?", story.id).map((r) => this.clipView(r)),
    }));
  }

  private syncView(player: Player) {
    const status = this.get<Status>("status");
    const storyId = this.get<string | null>("storyId");
    const round = this.get<number>("round");
    const story = status === "story" && storyId ? this.clips("id = ?", storyId)[0] : undefined;
    const stories = this.clips("kind = 'story'");
    return {
      type: "sync",
      code: this.get<string>("code"),
      you: { id: player.id, name: player.name, lang: player.lang, organiser: player.organiser === 1 },
      status,
      round,
      ticket: player.ticket ? (JSON.parse(player.ticket) as Ticket) : null,
      called: this.called(),
      players: this.players().map((p) => ({ id: p.id, name: p.name, organiser: p.organiser === 1 })),
      wins: this.winsView(),
      storyCount: stories.filter((s) => s.confirmed).length,
      minStories: MIN_STORIES,
      maxStories: MAX_STORIES,
      setup: player.organiser ? stories.map((s) => this.setupView(s)) : null,
      pastReplies:
        player.organiser && status === "lobby"
          ? this.clips("kind = 'reply' AND transcript IS NOT NULL").map((r) => this.setupView(r))
          : [],
      story: story ? this.clipView(story) : null,
      replies: story
        ? this.clips("kind = 'reply' AND parent = ? AND round = ?", story.id, round).map((r) => this.clipView(r))
        : [],
      keepsake: status === "finished" ? this.keepsakeView() : null,
      waiting: status === "finished" ? stories.filter((s) => s.confirmed && s.played_round !== round).length : 0,
      keep: this.get<boolean>("keep"),
    };
  }

  private sockets(): { ws: WebSocket; playerId: string }[] {
    return this.ctx.getWebSockets().flatMap((ws) => {
      const playerId = ws.deserializeAttachment() as string | null;
      return playerId ? [{ ws, playerId }] : [];
    });
  }

  private broadcast(message: object): void {
    const text = JSON.stringify(message);
    for (const { ws } of this.sockets()) ws.send(text);
  }

  private syncAll(): void {
    const players = new Map(this.players().map((p) => [p.id, p]));
    for (const { ws, playerId } of this.sockets()) ws.send(JSON.stringify(this.syncView(players.get(playerId)!)));
  }

  // ---------- game loop ----------

  private async setAlarm(): Promise<void> {
    if (this.get<Status>("status") === "playing") {
      await this.ctx.storage.setAlarm(this.get<number>("nextAt"));
    } else if (this.get<boolean>("keep")) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(this.get<number>("createdAt") + KEEP_DAYS * DAY);
    }
  }

  override async alarm(): Promise<void> {
    if (!this.exists()) return;
    if (this.get<Status>("status") === "playing") {
      await this.nextCall();
      return;
    }
    if (!this.get<boolean>("keep") && Date.now() >= this.get<number>("createdAt") + KEEP_DAYS * DAY) {
      for (const ws of this.ctx.getWebSockets()) ws.close(1000, "This room's 7 days are over.");
      await this.ctx.storage.deleteAll();
      this.createTables();
      return;
    }
    await this.setAlarm();
  }

  private async nextCall(): Promise<void> {
    const draw = this.get<number[]>("draw");
    const count = this.get<number>("count");
    const fullHouse = this.sql.exec("SELECT 1 FROM wins WHERE prize = 'full'").toArray().length > 0;
    if (fullHouse || count === draw.length) {
      await this.finish();
      return;
    }
    if (this.sockets().length === 0) {
      this.set("status", "paused");
      await this.setAlarm();
      return;
    }

    const number = draw[count]!;
    const round = this.get<number>("round");
    const story = this.clips("kind = 'story' AND confirmed = 1 AND number = ?", number)[0];
    const now = Date.now();
    this.set("count", count + 1);
    if (story) {
      this.sql.exec("UPDATE clips SET played_round = ? WHERE id = ?", round, story.id);
      this.set("status", "story");
      this.set("storyId", story.id);
    } else {
      this.set("nextAt", now + Number(this.env.CALL_INTERVAL_MS));
    }
    this.broadcast({
      type: "call",
      number,
      count: count + 1,
      at: now + LEAD_MS,
      story: story ? this.clipView(story) : null,
    });
    await this.setAlarm();
  }

  private async finish(): Promise<void> {
    this.set("status", "finished");
    await this.record(true);
    this.syncAll();
    await this.setAlarm();
  }

  private async record(finished: boolean): Promise<void> {
    const round = this.get<number>("round");
    const stories = this.clips("kind = 'story'");
    const played = stories.filter((s) => s.played_round === round);
    const answered = new Set(this.clips("kind = 'reply' AND round = ?", round).map((r) => r.parent));
    const suggested = stories.filter((s) => s.confirmed && s.suggested !== null);
    const players = this.players();
    await this.env.LEDGER.getByName("all").record({
      id: this.get<string>("gameId"),
      test: this.get<boolean>("test"),
      players: players.length,
      languages: new Set(players.map((p) => p.lang)).size,
      calls: this.get<number>("count"),
      storiesPlayed: played.length,
      storiesAnswered: played.filter((s) => answered.has(s.id)).length,
      // Stories carry over to later rounds, so their number checks are counted in round 1 only.
      numbersSuggested: round === 1 ? suggested.length : 0,
      numbersAccepted: round === 1 ? suggested.filter((s) => s.number === s.suggested).length : 0,
      minutes: (Date.now() - this.get<number>("startedAt")) / 60_000,
      finished,
      round,
    });
  }

  // ---------- organiser and player actions over the socket ----------

  private async start(): Promise<void> {
    if (this.get<Status>("status") !== "lobby") throw new Refusal("The game has already started.");
    const stories = this.clips("kind = 'story'");
    if (stories.some((s) => !s.confirmed)) throw new Refusal("Confirm the number for every story first.");
    if (stories.length < MIN_STORIES) throw new Refusal(`Add ${MIN_STORIES - stories.length} more stories to start.`);

    await this.fillSubtitles();
    if (this.get<Status>("status") !== "lobby") return; // A second tap got here first.

    // The draw is fixed before any ticket is dealt.
    this.set("draw", makeDraw());
    this.set("count", 0);
    for (const player of this.players()) {
      this.sql.exec("UPDATE players SET ticket = ? WHERE id = ?", JSON.stringify(makeTicket()), player.id);
    }
    this.set("gameId", crypto.randomUUID());
    this.set("startedAt", Date.now());
    this.set("status", "playing");
    this.set("nextAt", Date.now() + Number(this.env.CALL_INTERVAL_MS));
    this.syncAll();
    await this.record(false);
    await this.setAlarm();
  }

  private async resume(from: Status): Promise<void> {
    if (this.get<Status>("status") !== from) return;
    if (from === "story") await this.record(false);
    this.set("storyId", null);
    this.set("status", "playing");
    this.set("nextAt", Date.now() + LEAD_MS);
    this.broadcast({ type: "status", status: "playing" });
    await this.setAlarm();
  }

  private async pause(): Promise<void> {
    if (this.get<Status>("status") !== "playing") return;
    this.set("status", "paused");
    this.broadcast({ type: "status", status: "paused" });
    await this.setAlarm();
  }

  private async again(): Promise<void> {
    if (this.get<Status>("status") !== "finished") throw new Refusal("Finish this game first.");
    this.sql.exec("DELETE FROM wins");
    this.sql.exec("UPDATE players SET ticket = NULL");
    this.set("round", this.get<number>("round") + 1);
    this.set("draw", []);
    this.set("count", 0);
    this.set("storyId", null);
    this.set("status", "lobby");
    this.syncAll();
    await this.setAlarm();
  }

  private claim(player: Player, prize: Prize, ws: WebSocket): void {
    const status = this.get<Status>("status");
    if (status === "lobby" || status === "finished" || !player.ticket) throw new Refusal("There is no game to claim in.");
    const count = this.get<number>("count");
    const earlier = this.sql
      .exec<{ player: string; at_call: number }>("SELECT player, at_call FROM wins WHERE prize = ?", prize)
      .toArray();
    if (earlier.some((w) => w.player === player.id)) return;
    if (earlier.some((w) => w.at_call < count)) {
      ws.send(JSON.stringify({ type: "claim", prize, result: "taken" }));
      return;
    }
    if (!claimIsValid(JSON.parse(player.ticket) as Ticket, new Set(this.called()), prize)) {
      ws.send(JSON.stringify({ type: "claim", prize, result: "wrong" }));
      return;
    }
    // Two correct claims before the next number share the prize.
    this.sql.exec("INSERT INTO wins (prize, player, at_call) VALUES (?, ?, ?)", prize, player.id, count);
    this.broadcast({ type: "win", prize, name: player.name, wins: this.winsView() });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    try {
      const message = JSON.parse(String(data)) as { type: string; [key: string]: unknown };

      if (message.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", sent: message.sent, now: Date.now() }));
        return;
      }
      if (message.type === "hello") {
        const player = this.playerByToken(String(message.token));
        ws.serializeAttachment(player.id);
        ws.send(JSON.stringify(this.syncView(player)));
        return;
      }

      const playerId = ws.deserializeAttachment() as string | null;
      const player = this.players().find((p) => p.id === playerId);
      if (!player) throw new Refusal("Join the room first.", 401);

      if (message.type === "claim") {
        if (!PRIZES.includes(message.prize as Prize)) throw new Refusal("Unknown prize.");
        this.claim(player, message.prize as Prize, ws);
        return;
      }

      if (!player.organiser) throw new Refusal("Only the organiser can do that.", 403);
      switch (message.type) {
        case "start":
          return await this.start();
        case "pause":
          return await this.pause();
        case "resume":
          return await this.resume("paused");
        case "continue":
          return await this.resume("story");
        case "again":
          return await this.again();
        case "keep":
          this.set("keep", message.keep === true);
          this.syncAll();
          return await this.setAlarm();
        default:
          throw new Refusal("Unknown message.");
      }
    } catch (error) {
      if (!(error instanceof Refusal || error instanceof SarvamError)) throw error;
      ws.send(JSON.stringify({ type: "error", message: error.message }));
    }
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    ws.close(code === 1005 || code === 1006 ? 1000 : code);
  }

  // ---------- requests ----------

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (error instanceof Refusal) return Response.json({ error: error.message }, { status: error.status });
      if (error instanceof SarvamError) {
        console.error(error.message);
        return Response.json({ error: error.message }, { status: 502 });
      }
      throw error;
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = `${request.method} ${url.pathname}`;

    if (action === "POST /create") return this.create(request, url.searchParams.get("code")!);
    this.get("code"); // Refuses politely when the room does not exist.
    if (action === "POST /join") return this.join(request);
    if (action === "GET /ws") {
      if (request.headers.get("upgrade") !== "websocket") throw new Refusal("Expected a WebSocket.", 426);
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    const player = this.playerByToken(request.headers.get("authorization")?.replace("Bearer ", "") ?? "");
    if (action === "POST /stories") return this.addStory(request, player);
    if (action === "POST /replies") return this.addReply(request, player);

    const match = url.pathname.match(/^\/clips\/([0-9a-f-]{36})(\/story)?$/);
    if (match) {
      const clip = this.clip(match[1]!);
      if (match[2] && request.method === "POST") return this.replyToStory(clip, player);
      if (request.method === "GET") return this.audio(clip, player);
      if (request.method === "PUT") return this.confirmStory(request, clip, player);
      if (request.method === "DELETE") return this.removeClip(clip, player);
    }
    throw new Refusal("Not found", 404);
  }

  private async readPerson(request: Request): Promise<{ name: string; lang: Lang; test: boolean }> {
    const body = (await request.json()) as { name?: unknown; lang?: unknown; test?: unknown };
    const name = String(body.name ?? "").trim();
    if (name === "" || name.length > 30) throw new Refusal("Enter a name of up to 30 letters.");
    if (!LANGS.includes(body.lang as Lang)) throw new Refusal("Choose a language.");
    return { name, lang: body.lang as Lang, test: body.test === true };
  }

  private addPlayer(name: string, lang: Lang, organiser: boolean): Player {
    const status = this.get<Status>("status");
    const player: Player = {
      id: crypto.randomUUID(),
      token: crypto.randomUUID() + crypto.randomUUID(),
      name,
      lang,
      organiser: organiser ? 1 : 0,
      ticket: status === "lobby" || status === "finished" ? null : JSON.stringify(makeTicket()),
    };
    this.sql.exec(
      "INSERT INTO players (id, token, name, lang, organiser, ticket) VALUES (?, ?, ?, ?, ?, ?)",
      player.id,
      player.token,
      player.name,
      player.lang,
      player.organiser,
      player.ticket,
    );
    return player;
  }

  private async create(request: Request, code: string): Promise<Response> {
    if (this.exists()) throw new Refusal("That room code is taken. Try again.", 409);
    const { name, lang, test } = await this.readPerson(request);
    const start = { code, test, createdAt: Date.now(), status: "lobby", round: 1, draw: [], count: 0, storyId: null, keep: false };
    for (const [key, value] of Object.entries(start)) this.set(key, value);
    const player = this.addPlayer(name, lang, true);
    await this.setAlarm();
    return Response.json({ code, token: player.token });
  }

  private async join(request: Request): Promise<Response> {
    const { name, lang } = await this.readPerson(request);
    if (this.players().length >= MAX_PLAYERS) throw new Refusal(`This room is full (${MAX_PLAYERS} players).`);
    const player = this.addPlayer(name, lang, false);
    if (this.get<Status>("status") !== "lobby") {
      this.ctx.waitUntil(this.fillSubtitles().catch((error) => console.error(String(error))));
    }
    this.syncAll();
    return Response.json({ code: this.get<string>("code"), token: player.token });
  }

  private async readWav(request: Request, maxSeconds: number): Promise<ArrayBuffer> {
    const wav = await request.arrayBuffer();
    const tag = (from: number) => new TextDecoder().decode(wav.slice(from, from + 4));
    if (wav.byteLength <= WAV_HEADER || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Refusal("That is not a WAV recording.");
    if ((wav.byteLength - WAV_HEADER) / BYTES_PER_SECOND > maxSeconds) {
      throw new Refusal(`Keep the recording under ${maxSeconds} seconds.`);
    }
    return wav;
  }

  private insertClip(clip: Omit<Clip, "confirmed" | "played_round" | "round">, audio: ArrayBuffer): void {
    this.sql.exec(
      `INSERT INTO clips (id, kind, parent, speaker, number, suggested, transcript, spoken, risk, round, audio)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      clip.id,
      clip.kind,
      clip.parent,
      clip.speaker,
      clip.number,
      clip.suggested,
      clip.transcript,
      clip.spoken,
      clip.risk,
      this.get<number>("round"),
      audio,
    );
  }

  private roomLangs(): Lang[] {
    return [...new Set(this.players().map((p) => p.lang))];
  }

  /** Someone may join in a new language after the stories were added. */
  private async fillSubtitles(): Promise<void> {
    await Promise.all(
      this.clips("transcript IS NOT NULL").map(async (clip) => {
        const have = this.clipView(clip).subs;
        const missing = this.roomLangs().filter((lang) => !(lang in have));
        if (missing.length === 0) return;
        const subs = await subtitles(this.env, clip.transcript!, clip.spoken, missing);
        if (this.clips("id = ?", clip.id).length === 0) return; // Removed while it was being translated.
        this.saveSubtitles(clip.id, subs);
        // Stories still to come stay a surprise.
        if (clip.kind === "reply" || clip.played_round > 0) this.broadcast({ type: "subs", id: clip.id, subs: { ...have, ...subs } });
      }),
    );
  }

  private saveSubtitles(id: string, subs: Partial<Record<Lang, string>>): void {
    for (const [lang, text] of Object.entries(subs)) {
      this.sql.exec("INSERT OR REPLACE INTO subs (clip, lang, text) VALUES (?, ?, ?)", id, lang, text);
    }
  }

  private requireSetup(player: Player): void {
    if (!player.organiser) throw new Refusal("Only the organiser can add stories.", 403);
    if (this.get<Status>("status") !== "lobby") throw new Refusal("Stories can be changed only before a game starts.");
  }

  private requireSpaceForStory(): void {
    if (this.clips("kind = 'story'").length >= MAX_STORIES) throw new Refusal(`A room holds ${MAX_STORIES} stories.`);
  }

  private async addStory(request: Request, player: Player): Promise<Response> {
    this.requireSetup(player);
    this.requireSpaceForStory();
    const speaker = decodeURIComponent(request.headers.get("x-speaker") ?? "").trim();
    if (speaker === "" || speaker.length > 30) throw new Refusal("Say whose voice this is, in up to 30 letters.");
    if (request.headers.get("x-agreed") !== "yes") throw new Refusal("Confirm that this person agreed to be heard.");
    const wav = await this.readWav(request, STORY_SECONDS);

    const { text, lang } = await transcribe(this.env, wav);
    if (text === "") throw new Refusal("No words were heard in that recording. Try one with a clearer voice.");
    const [suggested, risk, subs] = await Promise.all([
      suggestNumber(this.env, text),
      privacyRisk(this.env, text),
      subtitles(this.env, text, lang, this.roomLangs()),
    ]);

    this.requireSetup(player);
    this.requireSpaceForStory();
    const id = crypto.randomUUID();
    this.insertClip(
      { id, kind: "story", parent: null, speaker, number: null, suggested, transcript: text, spoken: lang, risk },
      wav,
    );
    this.saveSubtitles(id, subs);
    this.syncAll();
    return Response.json(this.setupView(this.clip(id)));
  }

  private async confirmStory(request: Request, clip: Clip, player: Player): Promise<Response> {
    this.requireSetup(player);
    if (clip.kind !== "story") throw new Refusal("Only a story has a number.");
    const body = (await request.json()) as { number?: unknown; askedAgain?: unknown };
    const number = Number(body.number);
    if (!Number.isInteger(number) || number < 1 || number > 90) throw new Refusal("Pick a number from 1 to 90.");
    const other = this.clips("kind = 'story' AND number = ? AND id != ?", number, clip.id)[0];
    if (other) throw new Refusal(`${number} already belongs to ${other.speaker}. Pick another number.`);
    if (this.setupView(clip).askAgain && body.askedAgain !== true) {
      throw new Refusal(`Check with ${clip.speaker} again before saving this story.`);
    }
    this.sql.exec("UPDATE clips SET number = ?, confirmed = 1 WHERE id = ?", number, clip.id);
    this.syncAll();
    return Response.json(this.setupView(this.clip(clip.id)));
  }

  private async addReply(request: Request, player: Player): Promise<Response> {
    const storyId = this.get<string | null>("storyId");
    const requireOpenStory = () => {
      if (storyId === null || this.get<Status>("status") !== "story" || this.get<string | null>("storyId") !== storyId) {
        throw new Refusal("The game has moved on. Reply to the next story.", 409);
      }
      const replies = this.clips("kind = 'reply' AND parent = ? AND round = ?", storyId, this.get<number>("round"));
      if (replies.length >= MAX_REPLIES_PER_STORY) throw new Refusal("This story has all the replies it can hold.");
    };
    requireOpenStory();
    const wav = await this.readWav(request, REPLY_SECONDS);
    requireOpenStory();

    const id = crypto.randomUUID();
    this.insertClip(
      { id, kind: "reply", parent: storyId, speaker: player.name, number: null, suggested: null, transcript: null, spoken: null, risk: null },
      wav,
    );
    // The voice goes out at once. Its subtitles follow when they are ready.
    this.broadcast({ type: "reply", clip: this.clipView(this.clip(id)) });
    this.ctx.waitUntil(this.subtitleReply(id, wav));
    return Response.json({ id });
  }

  private async subtitleReply(id: string, wav: ArrayBuffer): Promise<void> {
    try {
      const { text, lang } = await transcribe(this.env, wav);
      if (text === "") throw new SarvamError("No words were heard in that reply");
      const subs = await subtitles(this.env, text, lang, this.roomLangs());
      if (this.clips("id = ?", id).length === 0) return; // Removed while it was being read.
      this.sql.exec("UPDATE clips SET transcript = ?, spoken = ? WHERE id = ?", text, lang, id);
      this.saveSubtitles(id, subs);
      this.broadcast({ type: "subs", id, subs });
    } catch (error) {
      if (!(error instanceof SarvamError)) throw error;
      console.error(error.message);
      this.broadcast({ type: "subsFailed", id });
    }
  }

  /** Turns a reply into a story for the next game. */
  private async replyToStory(clip: Clip, player: Player): Promise<Response> {
    this.requireSetup(player);
    this.requireSpaceForStory();
    if (clip.kind !== "reply") throw new Refusal("That is already a story.");
    if (!clip.transcript) throw new Refusal("That reply has no words to find a number in.");
    const [suggested, risk] = await Promise.all([
      suggestNumber(this.env, clip.transcript),
      privacyRisk(this.env, clip.transcript),
    ]);
    this.requireSetup(player);
    this.requireSpaceForStory();
    this.sql.exec("UPDATE clips SET kind = 'story', parent = NULL, suggested = ?, risk = ? WHERE id = ?", suggested, risk, clip.id);
    this.syncAll();
    return Response.json(this.setupView(this.clip(clip.id)));
  }

  private audio(clip: Clip, player: Player): Response {
    if (clip.kind === "story" && clip.played_round === 0 && !player.organiser) {
      throw new Refusal("This story has not come up yet.", 403);
    }
    const { audio } = this.sql.exec<{ audio: ArrayBuffer }>("SELECT audio FROM clips WHERE id = ?", clip.id).one();
    return new Response(audio, { headers: { "content-type": "audio/wav", "cache-control": "no-store" } });
  }

  /** Anyone in the room can take down a story or reply they have heard. */
  private removeClip(clip: Clip, player: Player): Response {
    if (clip.kind === "story" && clip.played_round === 0 && !player.organiser) {
      throw new Refusal("This story has not come up yet.", 403);
    }
    const ids = [clip.id, ...this.clips("parent = ?", clip.id).map((r) => r.id)];
    for (const id of ids) {
      this.sql.exec("DELETE FROM subs WHERE clip = ?", id);
      this.sql.exec("DELETE FROM clips WHERE id = ?", id);
      this.broadcast({ type: "removed", id });
    }
    this.syncAll();
    return Response.json({ removed: ids });
  }
}
