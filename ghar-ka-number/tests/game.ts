// Plays full games against the real server code, with a stand-in for Sarvam. No key and no credit needed.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { claimIsValid, PRIZES, type Prize, type Ticket } from "../src/engine.ts";

const PORT = 8799;
const SARVAM_PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---------- stand-in for Sarvam ----------

const STORIES = [
  { text: "I came to Bengaluru in 1984", heard: "1984", value: 1984, risk: 0.1 },
  { text: "मैं बाईस साल का था", heard: "बाईस", value: 22, risk: 0.1 },
  { text: "The secret is that we lost 45 thousand", heard: "45", value: 45, risk: 0.9 },
  { text: "Our bus was number 7", heard: "7", value: 7, risk: 0.1 },
  { text: "A story with no number", heard: "61", value: 61, risk: 0.1 }, // The model makes one up.
];
let nextText = "";
let failNext = "";
const seen = new Set<string>();

const sarvam = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  const path = request.url!;
  seen.add(path);
  assert.equal(request.headers["api-subscription-key"], "test-key");
  if (failNext === path) {
    failNext = "";
    response.writeHead(500).end("stand-in failure");
    return;
  }
  const story = STORIES.find((s) => body.includes(s.text));
  const reply = (value: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (path === "/speech-to-text") return reply({ transcript: nextText, language_code: "hi-IN" });
  if (path === "/translate") {
    const { input, target_language_code } = JSON.parse(body);
    return reply({ translated_text: `${target_language_code}: ${input}` });
  }
  if (path === "/v2/chat/completions") {
    const { heard = "", value = 0 } = story ?? {};
    return reply({ choices: [{ message: { content: JSON.stringify({ heard, value }) } }] });
  }
  if (path === "/v2/systemone") return reply({ answers: { check: { type: "noul", noul: story?.risk ?? 0 } } });
  response.writeHead(404).end();
});

// ---------- helpers ----------

function wav(seconds: number): Uint8Array<ArrayBuffer> {
  const data = Buffer.alloc(44 + seconds * 32_000);
  data.write("RIFF", 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16_000, 24);
  data.writeUInt32LE(32_000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(seconds * 32_000, 40);
  return new Uint8Array(data);
}

async function api(method: string, path: string, options: { token?: string; json?: object; audio?: Uint8Array<ArrayBuffer>; headers?: object } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
    body: options.audio ?? (options.json ? JSON.stringify(options.json) : undefined),
  });
  const isJson = response.headers.get("content-type")?.includes("json");
  return { status: response.status, data: isJson ? ((await response.json()) as any) : await response.arrayBuffer() };
}

class Phone {
  ws!: WebSocket;
  sync: any;
  calls: number[] = [];
  messages: any[] = [];
  claiming = true;

  constructor(
    readonly name: string,
    readonly code: string,
    readonly token: string,
  ) {}

  async connect() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/rooms/${this.code}/ws`);
    this.ws.on("message", (data) => this.receive(JSON.parse(String(data))));
    await new Promise((done, fail) => this.ws.once("open", done).once("error", fail));
    await this.ask({ type: "hello", token: this.token }, (m) => m.type === "sync");
  }

  receive(message: any) {
    this.messages.push(message);
    if (message.type === "sync") {
      this.sync = message;
      this.calls = [...message.called];
    }
    if (message.type === "call") this.calls.push(message.number);
    if (message.type === "call" && this.claiming) this.claimAll();
  }

  claimAll() {
    for (const prize of PRIZES) {
      if (claimIsValid(this.sync.ticket as Ticket, new Set(this.calls), prize)) this.send({ type: "claim", prize });
    }
  }

  send(message: object) {
    this.ws.send(JSON.stringify(message));
  }

  async waitFor(match: (message: any) => boolean, from = 0, ms = 20_000): Promise<any> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const found = this.messages.slice(from).find(match);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(`${this.name} waited too long for ${match}`);
  }

  /** Sends a message and waits for an answer that arrives after it. */
  async ask(message: object, match: (message: any) => boolean) {
    const from = this.messages.length;
    this.send(message);
    return this.waitFor(match, from);
  }
}

async function newRoom(names: string[], test = false) {
  const created = await api("POST", "/api/rooms", { json: { name: names[0], lang: "en", test } });
  assert.equal(created.status, 200);
  const code = created.data.code as string;
  const phones = [new Phone(names[0]!, code, created.data.token)];
  const langs = ["hi", "kn", "en"];
  for (const [i, name] of names.slice(1).entries()) {
    const joined = await api("POST", `/api/rooms/${code}/join`, { json: { name, lang: langs[i % 3] } });
    assert.equal(joined.status, 200);
    phones.push(new Phone(name, code, joined.data.token));
  }
  await Promise.all(phones.map((phone) => phone.connect()));
  return { code, phones };
}

async function addStories(code: string, token: string) {
  const numbers = [84, 22, 45, 7, 61];
  for (const [i, story] of STORIES.entries()) {
    nextText = story.text;
    const added = await api("POST", `/api/rooms/${code}/stories`, {
      token,
      audio: wav(2),
      headers: { "x-speaker": encodeURIComponent(`नानी ${i}`), "x-agreed": "yes" },
    });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.equal(added.data.suggested, [84, 22, 45, 7, null][i], "a made-up number is never suggested");
    assert.equal(added.data.askAgain, i === 2);
    const path = `/api/rooms/${code}/clips/${added.data.id}`;
    if (i === 1) {
      const clash = await api("PUT", path, { token, json: { number: 84 } });
      assert.equal(clash.status, 400, "two stories cannot share a number");
    }
    if (i === 2) {
      const hasty = await api("PUT", path, { token, json: { number: 45 } });
      assert.equal(hasty.status, 400, "a private story needs a second check");
    }
    const saved = await api("PUT", path, { token, json: { number: numbers[i], askedAgain: i === 2 } });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
  }
}

// ---------- the tests ----------

async function setupRules() {
  const { code, phones } = await newRoom(["Asha", "Ravi"], true);
  const [organiser, relative] = phones as [Phone, Phone];
  const rooms = `/api/rooms/${code}`;
  const speaker = { "x-speaker": "Nani", "x-agreed": "yes" };

  assert.match((await organiser.ask({ type: "start" }, (m) => m.type === "error")).message, /5 more stories/);
  assert.match((await relative.ask({ type: "start" }, (m) => m.type === "error")).message, /Only the organiser/);
  assert.equal((await api("POST", `${rooms}/stories`, { token: organiser.token, audio: wav(1), headers: { "x-speaker": "Nani" } })).status, 400);
  assert.equal((await api("POST", `${rooms}/stories`, { token: relative.token, audio: wav(1), headers: speaker })).status, 403);
  assert.equal((await api("POST", `${rooms}/stories`, { token: organiser.token, audio: wav(31), headers: speaker })).status, 400);
  assert.equal((await api("POST", `${rooms}/stories`, { audio: wav(1), headers: speaker })).status, 401);
  assert.equal((await api("POST", "/api/rooms/ZZZZZZ/join", { json: { name: "X", lang: "en" } })).status, 404);

  for (const path of ["/speech-to-text", "/translate", "/v2/chat/completions", "/v2/systemone"]) {
    failNext = path;
    nextText = STORIES[0]!.text;
    const failed = await api("POST", `${rooms}/stories`, { token: organiser.token, audio: wav(1), headers: speaker });
    assert.equal(failed.status, 502, `${path} failing is reported`);
  }
  assert.equal(organiser.sync.setup.length, 0, "a failed story leaves nothing behind");
  phones.forEach((p) => p.ws.close());
  console.log("ok  setup rules, consent and visible failures");
}

async function fullGame() {
  const { code, phones } = await newRoom(["Asha", "Ravi", "Meera", "Kiran", "Dadi", "Zoya"]);
  const [organiser, ravi, meera, kiran, dadi] = phones as [Phone, Phone, Phone, Phone, Phone];
  const rooms = `/api/rooms/${code}`;
  await addStories(code, organiser.token);
  await sleep(100);

  assert.equal(ravi.sync.setup, null, "relatives cannot see the stories in advance");
  assert.equal(ravi.sync.storyCount, 5);
  assert.ok(!JSON.stringify(ravi.messages).includes("Bengaluru"), "no story text reaches relatives early");
  const secret = organiser.sync.setup[0].id;
  assert.equal((await api("GET", `${rooms}/clips/${secret}`, { token: ravi.token })).status, 403);
  assert.equal((await api("DELETE", `${rooms}/clips/${secret}`, { token: ravi.token })).status, 403);

  phones.forEach((p) => (p.claiming = false));
  organiser.send({ type: "start" });
  await Promise.all(phones.map((p) => p.waitFor((m) => m.type === "sync" && m.ticket !== null)));
  assert.equal(new Set(phones.map((p) => JSON.stringify(p.sync.ticket))).size, 6, "six different tickets");

  // A false claim on the first number.
  await ravi.waitFor((m) => m.type === "call");
  assert.equal((await ravi.ask({ type: "claim", prize: "full" }, (m) => m.type === "claim")).result, "wrong");

  // Two correct claims before the next number share the prize. The third is late.
  let replied = 0;
  let removedReply = "";
  let droppedOnce = false;
  let sharedTested = false;
  while (organiser.sync.status !== "finished") {
    const story = organiser.messages.filter((m) => m.type === "call" && m.story).at(-1);
    const answered = organiser.messages.filter((m) => m.type === "status" && m.status === "playing").length;
    const storiesSoFar = organiser.messages.filter((m) => m.type === "call" && m.story).length;
    const pauses = organiser.messages.filter((m) => m.type === "status" && m.status === "paused").length;

    if (story && storiesSoFar > answered - pauses) {
      // A phone that was away when the story opened gets it in the full state on return.
      const opened = (m: any) => (m.type === "call" ? m.number : m.type === "sync" ? m.story?.number : null) === story.number;
      await Promise.all(phones.map((p) => p.waitFor(opened)));
      const heard = await api("GET", `${rooms}/clips/${story.story.id}`, { token: ravi.token });
      assert.equal(heard.status, 200);
      assert.equal((heard.data as ArrayBuffer).byteLength, wav(2).byteLength, "the recording arrives unchanged");
      assert.equal(Object.keys(story.story.subs).length, 3, "subtitles in every language");

      const before = phones.map((p) => p.messages.length);
      if (storiesSoFar <= 3) {
        nextText = `Reply number ${storiesSoFar}, I was ${30 + storiesSoFar}`;
        if (storiesSoFar === 3) failNext = "/translate";
        const sent = await api("POST", `${rooms}/replies`, { token: meera.token, audio: wav(3) });
        assert.equal(sent.status, 200, JSON.stringify(sent.data));
        await Promise.all(phones.map((p, i) => p.waitFor((m) => m.type === "reply" && m.clip.id === sent.data.id, before[i])));
        const outcome = storiesSoFar === 3 ? "subsFailed" : "subs";
        await Promise.all(phones.map((p, i) => p.waitFor((m) => m.type === outcome && m.id === sent.data.id, before[i])));
        replied++;
        if (storiesSoFar === 2) {
          removedReply = sent.data.id;
          assert.equal((await api("DELETE", `${rooms}/clips/${removedReply}`, { token: dadi.token })).status, 200);
          await Promise.all(phones.map((p, i) => p.waitFor((m) => m.type === "removed" && m.id === removedReply, before[i])));
          assert.equal((await api("GET", `${rooms}/clips/${removedReply}`, { token: ravi.token })).status, 404);
          replied--;
        }
      }
      if (storiesSoFar === 1) {
        assert.equal((await api("POST", `${rooms}/replies`, { token: meera.token, audio: wav(16) })).status, 400, "replies stop at 15 seconds");
        assert.match((await ravi.ask({ type: "continue" }, (m) => m.type === "error")).message, /Only the organiser/);
        await kiran.ws.close();
        await sleep(50);
        droppedOnce = true;
      }
      await organiser.ask({ type: "continue" }, (m) => m.type === "status" && m.status === "playing");
      if (storiesSoFar === 1) {
        // The next number is a second away, so the game can be paused before another story opens.
        await organiser.ask({ type: "pause" }, (m) => m.type === "status" && m.status === "paused");
        const late = await api("POST", `${rooms}/replies`, { token: meera.token, audio: wav(1) });
        assert.equal(late.status, 409, "a reply after Continue is refused");
        await organiser.ask({ type: "resume" }, (m) => m.type === "status" && m.status === "playing");
        await sleep(1_300); // Kiran misses a few numbers.
        await kiran.connect();
        assert.deepEqual(kiran.calls, organiser.calls.slice(0, kiran.calls.length));
      }
      continue;
    }

    const ready = phones.filter((p) => p.calls.length > 0 && claimIsValid(p.sync.ticket, new Set(p.calls), "firstFive"));
    if (!sharedTested && ready.length >= 3) {
      await organiser.ask({ type: "pause" }, (m) => m.type === "status" || (m.type === "call" && m.story));
      if (organiser.messages.at(-1)?.status !== "paused") continue;
      const [first, second, third] = ready as [Phone, Phone, Phone];
      await first.ask({ type: "claim", prize: "firstFive" }, (m) => m.type === "win" && m.name === first.name);
      const both = await second.ask({ type: "claim", prize: "firstFive" }, (m) => m.type === "win" && m.name === second.name);
      assert.deepEqual(both.wins.firstFive, [first.name, second.name]);
      const from = organiser.messages.length;
      organiser.send({ type: "resume" });
      await organiser.waitFor((m) => m.type === "call", from);
      assert.equal((await third.ask({ type: "claim", prize: "firstFive" }, (m) => m.type === "claim")).result, "taken");
      sharedTested = true;
      phones.forEach((p) => {
        p.claiming = true;
        p.claimAll();
      });
    }
    await sleep(5);
  }

  await sleep(200);
  assert.ok(sharedTested && droppedOnce);
  assert.ok(replied >= 1);
  for (const phone of phones) {
    assert.equal(phone.sync.status, "finished", `${phone.name} saw the end`);
    assert.deepEqual(phone.sync.called, organiser.sync.called, `${phone.name} has the same numbers`);
    assert.deepEqual(phone.sync.wins, organiser.sync.wins);
  }

  // Check every winner again, from the tickets and the call order alone.
  const wins = organiser.sync.wins as Record<Prize, string[]>;
  const called = organiser.sync.called as number[];
  for (const prize of ["top", "middle", "bottom", "full"] as const) {
    if (!wins[prize]) continue;
    for (const name of wins[prize]) {
      const phone = phones.find((p) => p.name === name)!;
      assert.ok(claimIsValid(phone.sync.ticket, new Set(called), prize), `${name} really has ${prize}`);
    }
  }
  assert.ok(wins.full, "the game ends with a full house");
  const firstFull = called.findIndex((_, i) => phones.some((p) => claimIsValid(p.sync.ticket, new Set(called.slice(0, i + 1)), "full"))) + 1;
  assert.equal(called.length, firstFull, "the game stops at the first full house");
  assert.ok(!JSON.stringify(organiser.sync.keepsake).includes(removedReply), "a removed reply is gone from the keepsake");

  const played = organiser.sync.keepsake.length;
  const proof = (await api("GET", "/api/proof")).data;
  assert.equal(proof.gamesStarted, 1, "test rooms are not counted");
  assert.equal(proof.gamesFinished, 1);
  assert.equal(proof.players, 6);
  assert.equal(proof.storiesPlayed, played);
  assert.equal(proof.storiesAnswered, replied);
  assert.deepEqual([proof.numbersSuggested, proof.numbersAccepted], [4, 4]);
  console.log(`ok  full game: 6 phones, ${called.length} calls, ${played} stories, ${replied} answered, prizes ${JSON.stringify(wins)}`);

  // Next round: a reply becomes a story.
  await organiser.ask({ type: "again" }, (m) => m.type === "sync" && m.status === "lobby");
  assert.equal(organiser.sync.round, 2);
  const reply = organiser.sync.pastReplies[0];
  assert.ok(reply.transcript.startsWith("Reply number"));
  const promoted = await api("POST", `${rooms}/clips/${reply.id}/story`, { token: organiser.token });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.data));
  assert.equal(promoted.data.kind, "story");
  assert.match((await organiser.ask({ type: "start" }, (m) => m.type === "error")).message, /Confirm the number/);
  assert.equal((await api("PUT", `${rooms}/clips/${reply.id}`, { token: organiser.token, json: { number: 31 } })).status, 200);
  await organiser.ask({ type: "start" }, (m) => m.type === "sync" && m.status === "playing");
  phones.forEach((p) => p.ws.close());
  console.log("ok  second round starts with a reply turned into a story");
}

const WINDOWS = process.platform === "win32";
const store = mkdtempSync(join(tmpdir(), "ghar-"));
sarvam.listen(SARVAM_PORT);
// Node runs wrangler directly, so this works on Windows too, where there is no bare `npx` to spawn.
const server = spawn(
  process.execPath,
  ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", String(PORT), "--persist-to", store, "--var", `SARVAM_BASE_URL:http://127.0.0.1:${SARVAM_PORT}`, "--var", "SARVAM_API_KEY:test-key", "--var", "CALL_INTERVAL_MS:60"],
  { stdio: ["ignore", "pipe", "pipe"], detached: !WINDOWS },
);
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let failed = false;
try {
  const end = Date.now() + 60_000;
  while (!(await fetch(`${BASE}/api/proof`).then((r) => r.ok, () => false))) {
    if (Date.now() > end) throw new Error("The server did not start");
    await sleep(200);
  }
  await setupRules();
  await fullGame();
  assert.deepEqual([...seen].sort(), ["/speech-to-text", "/translate", "/v2/chat/completions", "/v2/systemone"]);
} catch (error) {
  failed = true;
  console.error(error, "\n--- server log ---\n", log.slice(-3_000));
} finally {
  // Stop wrangler and the workerd it started. Windows has no process groups, so taskkill takes the tree.
  if (WINDOWS) spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"]);
  else process.kill(-server.pid!, "SIGTERM");
  sarvam.close();
  rmSync(store, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
