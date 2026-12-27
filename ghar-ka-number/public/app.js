import { loadDemoScript, startDemo } from "./demo.js";
import { drawDots } from "./dots.js";
import { clearSound, dropSound, enqueue, setSoundListeners, soundIsIdle, startRecording, stopRecording, toWav, unlockSound } from "./sound.js";
import { LANGUAGE_NAMES, say } from "./strings.js";

const PRIZES = ["firstFive", "top", "middle", "bottom", "full"];
const STORY_SECONDS = 30;
const REPLY_SECONDS = 15;
const STALE_CALL_MS = 5_000;

const app = document.getElementById("app");
const storyLayer = document.getElementById("story");
const toastBox = document.getElementById("toast");
const offlineBar = document.getElementById("offline");

let session = null; // { code, token }
let room = null; // the last full state from the server, kept up to date by later messages
let socket = null;
let demo = null; // stands in for the server while the guided demo runs
let clockOffset = 0;
let screen = null; // { name, update() }
let storyScreen = null;

// ---------- small helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const t = (key, values) => say(room.you.lang, key, values);
const organiserName = () => room.players.find((p) => p.organiser).name;
const store = {
  get: (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
  set: (key, value) => localStorage.setItem(key, JSON.stringify(value)),
};

let toastTimer = 0;
function toast(message, isProblem = false) {
  toastBox.textContent = message;
  toastBox.className = isProblem ? "show problem" : "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastBox.className = ""), 4_500);
}
const problem = (error) => {
  console.error(error);
  toast(error.message, true);
};

function show(name, node, update = () => {}) {
  app.replaceChildren(node);
  app.dataset.screen = name;
  screen = { name, update };
  scrollTo(0, 0);
}

async function api(method, path, { json, audio, headers } = {}) {
  const response = await fetch(`/api/rooms${path}`, {
    method,
    headers: { ...(session ? { authorization: `Bearer ${session.token}` } : {}), ...headers },
    body: audio ?? (json ? JSON.stringify(json) : undefined),
  });
  if (response.headers.get("content-type")?.startsWith("audio/")) return response.blob();
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Runs a task from a button: locks it while busy and shows any problem. */
function button(label, task, props = {}) {
  const node = el("button", { type: "button", ...props }, label);
  node.addEventListener("click", async () => {
    node.disabled = true;
    try {
      await task();
    } catch (error) {
      problem(error);
    } finally {
      node.disabled = false;
    }
  });
  return node;
}

// ---------- voices ----------

const urls = new Map();

function loadOnce(key, load) {
  if (!urls.has(key)) {
    const pending = load().then((blob) => URL.createObjectURL(blob));
    pending.catch(() => urls.delete(key));
    urls.set(key, pending);
  }
  return urls.get(key);
}

const loadClip = (id) => loadOnce(id, () => (demo ? demo.voice(id) : api("GET", `/${session.code}/clips/${id}`)));

const loadHost = (lang, number) =>
  loadOnce(`${lang}/${number}`, async () => {
    const response = await fetch(`/calls/${lang}/${number}.mp3`);
    if (!response.headers.get("content-type")?.startsWith("audio/")) {
      throw new Error(`The host's voice for ${LANGUAGE_NAMES[lang]} ${number} is missing. Run make_calls.py.`);
    }
    return response.blob();
  });

async function fetchHostAhead(lang) {
  for (let number = 1; number <= 90; number++) await loadHost(lang, number);
}

function playClip(clip, onStart) {
  enqueue({ id: clip.id, load: () => loadClip(clip.id), onStart });
}

// ---------- connection ----------

function connect() {
  socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/rooms/${session.code}/ws`);
  let bestTrip = Infinity;
  socket.onopen = () => {
    offlineBar.hidden = true;
    for (let i = 0; i < 3; i++) setTimeout(() => send({ type: "ping", sent: performance.now() }), i * 300);
    send({ type: "hello", token: session.token });
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "pong") {
      const trip = performance.now() - message.sent;
      if (trip < bestTrip) {
        bestTrip = trip;
        clockOffset = message.now + trip / 2 - Date.now();
      }
      return;
    }
    receive(message);
  };
  socket.onclose = () => {
    offlineBar.hidden = false;
    setTimeout(connect, 1_500);
  };
}

function send(message) {
  if (demo) return demo.send(message);
  if (socket.readyState !== WebSocket.OPEN) throw new Error("Connection lost. Try again in a moment.");
  socket.send(JSON.stringify(message));
}

function receive(message) {
  switch (message.type) {
    case "sync": {
      const first = room === null;
      room = message;
      document.documentElement.lang = room.you.lang === "od" ? "or" : room.you.lang;
      document.body.dataset.paper = room.players.findIndex((p) => p.id === room.you.id) % 4;
      if (first && !demo) fetchHostAhead(room.you.lang).catch(problem);
      render();
      return;
    }
    case "call":
      return hearCall(message);
    case "status":
      if (room.status === "story") {
        clearSound(); // The organiser moved on before every recording here had finished.
        closeStory();
      }
      room.status = message.status;
      return screen.update();
    case "reply":
      return storyScreen?.addReply(message.clip);
    case "subs":
      return storyScreen?.setSubtitles(message.id, message.subs);
    case "subsFailed":
      return storyScreen?.setSubtitles(message.id, null);
    case "removed":
      dropSound(message.id);
      urls.delete(message.id);
      return storyScreen?.remove(message.id);
    case "win":
      room.wins = message.wins;
      toast(message.own ? t("youWin", { prize: t(message.prize) }) : t("win", { name: message.name, prize: t(message.prize) }));
      return screen.update();
    case "claim":
      return toast(t(message.result === "wrong" ? "claimWrong" : "claimTaken", { prize: t(message.prize) }));
    case "error":
      return toast(message.message, true);
  }
}

function hearCall({ number, at, story }) {
  room.status = story ? "story" : "playing";
  enqueue({
    id: `call-${number}`,
    load: () => loadHost(room.you.lang, number),
    at: at - clockOffset,
    // A phone waking from sleep catches up silently instead of reading out old numbers.
    isStale: () => Date.now() > at - clockOffset + STALE_CALL_MS,
    onStart() {
      // A full state sent while this call was waiting its turn may already hold the number.
      if (!room.called.includes(number)) room.called.push(number);
      screen.update();
    },
  });
  if (story) playClip(story, () => openStory(story, []));
}

function render() {
  const name = room.status === "lobby" ? "lobby" : room.status === "finished" ? "finished" : "game";
  if (screen?.name !== name) ({ lobby: showLobby, game: showGame, finished: showFinished })[name]();
  screen.update();
  if (room.status === "story") {
    // A phone that joins or reconnects during a story sees it at once. One already in it changes nothing.
    if (soundIsIdle() && !storyScreen) openStory(room.story, room.replies);
  } else closeStory();
}

// ---------- first screens ----------

function languageField() {
  const chosen = navigator.language.slice(0, 2) in LANGUAGE_NAMES ? navigator.language.slice(0, 2) : "en";
  const langs = Object.entries(LANGUAGE_NAMES).map(([code, label]) =>
    el("label", { class: "pick" }, el("input", { type: "radio", name: "lang", value: code, checked: code === chosen }), el("span", { lang: code }, label)),
  );
  return {
    node: el("fieldset", {}, el("legend", {}, "Hear the game in"), el("div", { class: "picks" }, langs)),
    read: () => document.querySelector('input[name="lang"]:checked').value,
  };
}

function personFields() {
  const name = el("input", { id: "name", maxLength: 30, autocomplete: "given-name", required: true });
  const language = languageField();
  return {
    nodes: [el("label", { class: "field" }, "Your name", name), language.node],
    read: () => ({ name: name.value, lang: language.read() }),
  };
}

function enterForm(title, intro, label, path) {
  const person = personFields();
  const submit = el("button", { class: "main" }, label);
  const form = el("form", { class: "sheet" }, el("h1", {}, title), el("p", {}, intro), ...person.nodes, submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    unlockSound();
    submit.disabled = true;
    try {
      const test = new URLSearchParams(location.search).has("test");
      session = await api("POST", path, { json: { ...person.read(), test } });
      store.set(`ghar:${session.code}`, session);
      history.replaceState(null, "", `/r/${session.code}`);
      connect();
    } catch (error) {
      submit.disabled = false;
      problem(error);
    }
  });
  return form;
}

function showHome(script) {
  const dots = el("canvas", { class: "dots", role: "img", "aria-label": "84" });
  show(
    "home",
    el(
      "div",
      { class: "home" },
      el("h1", {}, "Ghar Ka Number"),
      el("p", { class: "lead" }, "Family Tambola where some numbers carry your family's own stories."),
      el(
        "figure",
        {},
        dots,
        el("figcaption", {}, "Say the host calls 84. The game stops, and everyone hears Nani's own voice: how she came to the city in 1984."),
      ),
      script && el("button", { class: "main", type: "button", onclick: () => showDemoStart(script) }, "Try our family's game"),
      el("button", { class: script ? "wide" : "main", type: "button", onclick: showCreate }, "Start a family room"),
      el("p", { class: "small" }, "Free, with no money involved. Recordings are deleted after 7 days unless you keep them."),
    ),
  );
  drawDots(dots, "84");
}

function showDemoStart(script) {
  const language = languageField();
  const play = () => {
    unlockSound();
    document.getElementById("demo-label").hidden = false;
    const lang = language.read();
    demo = startDemo(script, lang, say(lang, "demoReply"), receive);
  };
  show(
    "demo",
    el(
      "div",
      { class: "sheet" },
      el("h1", {}, "Play our family's game"),
      el("p", {}, "Two real recordings from our family, in a guided demo of about two minutes. The order is set in advance and the other players are scripted."),
      el("p", {}, "Tap your numbers when the host calls them. Get five and claim the first prize before we do."),
      language.node,
      el("button", { class: "main", type: "button", onclick: play }, "Play"),
    ),
  );
}

const showCreate = () =>
  show("create", enterForm("Start a family room", "You add the stories first. Then you share one link with everyone.", "Create the room", ""));

const showJoin = (code) =>
  show("join", enterForm("Join your family's game", "No phone call needed. You can talk inside the game.", "Join the game", `/${code}/join`));

function showRejoin() {
  show(
    "rejoin",
    el(
      "div",
      { class: "sheet" },
      el("h1", {}, "You are already in this room"),
      el("p", {}, "Tap to go back in with sound."),
      el("button", { class: "main", type: "button", onclick: () => (unlockSound(), connect()) }, "Go back in"),
    ),
  );
}

// ---------- lobby ----------

function showLobby() {
  clearSound();
  const link = `${location.origin}/r/${room.code}`;
  const people = el("ul", { class: "people" });
  if (!room.you.organiser) {
    show(
      "lobby",
      el(
        "div",
        { class: "sheet" },
        el("h1", {}, t("waiting", { name: organiserName() })),
        el("p", {}, t("noCall")),
        el("p", {}, t("tapToMark")),
        el("h2", {}, t("playersHere")),
        people,
      ),
      () => people.replaceChildren(...room.players.map((p) => el("li", {}, p.name))),
    );
    return;
  }

  const stories = el("ul", { class: "stories" });
  const replies = el("div");
  const count = el("p", { class: "count" });
  const start = button("Start the game", () => send({ type: "start" }), { class: "main" });
  const cards = new Map();
  const adder = storyAdder();

  show(
    "lobby",
    el(
      "div",
      { class: "sheet" },
      el("h1", {}, "Get the room ready"),
      el("section", {}, el("h2", {}, "Family stories"), count, stories, adder, replies),
      el(
        "section",
        {},
        el("h2", {}, "Invite the family"),
        el("p", { class: "link" }, link),
        button("Share the link", () =>
          navigator.share
            ? navigator.share({ title: "Ghar Ka Number", text: "Join our family Tambola", url: link }).catch((e) => e.name === "AbortError" || Promise.reject(e))
            : navigator.clipboard.writeText(link).then(() => toast("Link copied")),
        ),
        people,
      ),
      start,
    ),
    () => {
      people.replaceChildren(...room.players.map((p) => el("li", {}, p.name)));
      const missing = room.minStories - room.storyCount;
      const unsaved = room.setup.length - room.storyCount;
      count.textContent =
        missing > 0
          ? `${room.storyCount} of ${room.minStories} saved. Add ${missing} more to start.`
          : `${room.storyCount} saved. You can have up to ${room.maxStories}.`;
      start.disabled = missing > 0 || unsaved > 0;
      adder.hidden = room.setup.length >= room.maxStories;

      // A card is rebuilt only when it changes, so a half-typed number survives someone joining.
      for (const [id] of cards) if (!room.setup.some((s) => s.id === id)) cards.delete(id);
      for (const story of room.setup) {
        const version = `${story.confirmed}-${story.number}`;
        if (cards.get(story.id)?.version !== version) cards.set(story.id, { version, node: storyCard(story) });
      }
      const wanted = room.setup.map((s) => cards.get(s.id).node);
      if (wanted.length !== stories.children.length || wanted.some((node, i) => stories.children[i] !== node)) stories.replaceChildren(...wanted);

      replies.replaceChildren(
        ...(room.pastReplies.length === 0 || adder.hidden
          ? []
          : [
              el("h3", {}, "Use an answer from the last game"),
              el(
                "ul",
                { class: "stories" },
                room.pastReplies.map((reply) =>
                  el("li", {}, el("p", {}, el("b", {}, reply.speaker), ` ${reply.transcript}`), button("Use as a story", () => api("POST", `/${room.code}/clips/${reply.id}/story`))),
                ),
              ),
            ]),
      );
    },
  );
}

function storyAdder() {
  const speaker = el("input", { maxLength: 30, autocomplete: "off" });
  const agreed = el("input", { type: "checkbox" });
  const file = el("input", { type: "file", accept: "audio/*,.ogg,.opus,.m4a,.mp3,.wav", hidden: true });
  const status = el("p", { class: "status", role: "status" });
  let recording = false;

  const check = () => {
    if (speaker.value.trim() === "") throw new Error("Say whose voice this is first.");
    if (!agreed.checked) throw new Error("Confirm that this person agreed to be heard.");
  };
  const upload = async (blob) => {
    status.textContent = "Listening to the story. This takes a few seconds.";
    try {
      const audio = await toWav(blob, STORY_SECONDS);
      await api("POST", `/${room.code}/stories`, { audio, headers: { "x-speaker": encodeURIComponent(speaker.value.trim()), "x-agreed": "yes" } });
      speaker.value = "";
      agreed.checked = false;
    } finally {
      status.textContent = "";
    }
  };

  const record = button("Record it now", async () => {
    if (!recording) {
      check();
      await startRecording();
      recording = true;
      record.textContent = "Stop recording";
      record.classList.add("live");
      status.textContent = `Recording. Keep it under ${STORY_SECONDS} seconds.`;
      return;
    }
    recording = false;
    record.textContent = "Record it now";
    record.classList.remove("live");
    await upload(await stopRecording());
  });
  const choose = button("Add a voice note", () => {
    check();
    file.click();
  });
  file.addEventListener("change", async () => {
    const [chosen] = file.files;
    file.value = "";
    if (chosen) await upload(chosen).catch(problem);
  });

  return el(
    "div",
    { class: "adder" },
    el("p", {}, "Use a short memory with a year, an age or a house number in it. An old WhatsApp voice note works."),
    el("label", { class: "field" }, "Whose voice is it?", speaker),
    el("label", { class: "tick" }, agreed, el("span", {}, "They agreed that the family can hear this")),
    el("div", { class: "row" }, choose, record),
    file,
    status,
  );
}

function storyCard(story) {
  const path = `/${room.code}/clips/${story.id}`;
  const listen = button("Listen", () => playClip(story));
  const remove = button("Remove", () => confirm("Remove this story?") && api("DELETE", path));
  if (story.confirmed) {
    return el("li", { class: "saved" }, el("b", { class: "coin" }, String(story.number)), el("div", {}, el("b", {}, story.speaker), el("p", {}, story.transcript)), el("div", { class: "row" }, listen, remove));
  }
  const number = el("input", { type: "number", min: 1, max: 90, inputMode: "numeric", value: story.suggested ?? "" });
  const asked = el("input", { type: "checkbox" });
  return el(
    "li",
    {},
    el("b", {}, story.speaker),
    el("p", {}, story.transcript),
    el("label", { class: "field number" }, story.suggested ? "Is this the number?" : "No number was heard. Pick one from 1 to 90", number),
    story.askAgain && el("label", { class: "tick warn" }, asked, el("span", {}, `This may be private. I checked with ${story.speaker} again.`)),
    el(
      "div",
      { class: "row" },
      button("Save this story", () => api("PUT", path, { json: { number: Number(number.value), askedAgain: asked.checked } }), { class: "strong" }),
      listen,
      remove,
    ),
  );
}

// ---------- game ----------

function showGame() {
  const marksKey = `marks:${room.code}:${room.round}`;
  const marks = new Set(store.get(marksKey) ?? []);
  const last = el("div", { class: "last", "aria-live": "polite" });
  const count = el("p", { class: "count" });
  const recent = el("ol", { class: "recent" });
  const control = room.you.organiser
    ? button("Pause", () => send({ type: room.status === "paused" ? "resume" : "pause" }), { class: "control" })
    : null;
  const board = el("div", { class: "board" });

  const cells = new Map();
  const ticket = el(
    "div",
    { class: "ticket" },
    room.ticket.flatMap((row) =>
      row.map((number) => {
        if (number === 0) return el("span", { class: "blank" });
        const cell = el("button", { type: "button", class: "cell", "aria-pressed": marks.has(number) }, String(number));
        cell.addEventListener("click", () => {
          if (!room.called.includes(number)) return toast(t("notCalled", { n: number }));
          marks.has(number) ? marks.delete(number) : marks.add(number);
          cell.setAttribute("aria-pressed", marks.has(number));
          store.set(marksKey, [...marks]);
        });
        cells.set(number, cell);
        return cell;
      }),
    ),
  );

  const prizes = PRIZES.map((prize) => {
    const winners = el("small");
    const node = el("button", { type: "button", class: `prize ${prize}`, onclick: () => send({ type: "claim", prize }) }, el("span", {}, t(prize)), winners);
    return { prize, node, winners };
  });

  show(
    "game",
    el(
      "div",
      { class: "game" },
      el("header", {}, last, el("div", {}, count, recent, control)),
      ticket,
      el("div", { class: "prizes" }, prizes.map((p) => p.node)),
      el("details", {}, el("summary", {}, t("allCalled")), board),
    ),
    () => {
      const number = room.called.at(-1);
      last.textContent = number ?? "";
      last.classList.toggle("empty", number === undefined);
      count.textContent = room.status === "paused" ? t("paused") : number === undefined ? t("getReady") : t("count", { n: room.called.length });
      recent.replaceChildren(...room.called.slice(-6, -1).reverse().map((n) => el("li", {}, String(n))));
      if (control) {
        control.textContent = room.status === "paused" ? "Resume" : "Pause";
        control.hidden = room.status === "story";
      }
      for (const { prize, node, winners } of prizes) {
        const names = room.wins[prize];
        node.disabled = Boolean(names);
        winners.textContent = names?.join(", ") ?? "";
      }
      const called = new Set(room.called);
      board.replaceChildren(...Array.from({ length: 90 }, (_, i) => el("span", { class: called.has(i + 1) ? "on" : "" }, String(i + 1))));
    },
  );
}

// ---------- story moment ----------

const removeButton = (clip) =>
  !demo && button(t("remove"), () => confirm(t("removeAsk")) && api("DELETE", `/${room.code}/clips/${clip.id}`));

function voiceBlock(clip, heading) {
  const words = el("p", { class: "words" });
  const setWords = (subs) => {
    words.textContent = subs === null ? t("subsFailed") : (subs[room.you.lang] ?? t("subsWait"));
    words.classList.toggle("quiet", !subs?.[room.you.lang]);
  };
  setWords(clip.subs);
  const node = el(
    "article",
    {},
    el("h2", {}, heading),
    words,
    el(
      "div",
      { class: "row" },
      button(t("hearAgain"), () => playClip(clip)),
      removeButton(clip),
    ),
  );
  return { node, setWords };
}

function openStory(story, replies) {
  const dots = el("canvas", { class: "dots", role: "img", "aria-label": story ? String(story.number) : "" });
  const thread = el("div", { class: "thread" });
  const blocks = new Map();
  const talk = talkButton();
  const add = (clip, heading) => {
    const block = voiceBlock(clip, heading);
    blocks.set(clip.id, block);
    thread.append(block.node);
    block.node.scrollIntoView({ block: "nearest" });
  };

  storyLayer.replaceChildren(
    dots,
    thread,
    el(
      "footer",
      {},
      story ? talk.node : null,
      room.you.organiser
        ? button("Continue the game", () => send({ type: "continue" }), { class: "continue" })
        : el("p", {}, t("waitContinue", { name: organiserName() })),
    ),
  );
  storyLayer.hidden = false;
  app.inert = true;

  storyScreen = {
    addReply(clip) {
      add(clip, clip.own ? t("yourAnswer") : t("replies", { name: clip.speaker }));
      playClip(clip);
    },
    setSubtitles: (id, subs) => blocks.get(id)?.setWords(subs),
    remove(id) {
      if (!blocks.has(id)) return;
      blocks.get(id).node.replaceChildren(el("p", { class: "words quiet" }, t("storyRemoved")));
      if (id === story.id) talk.node.hidden = true;
    },
    refresh: talk.refresh,
  };

  if (story) {
    add(story, t("remembers", { name: story.speaker }));
    drawDots(dots, String(story.number));
    for (const reply of replies) add(reply, t("replies", { name: reply.speaker }));
  } else {
    dots.hidden = true;
    thread.append(el("p", { class: "words quiet" }, t("storyRemoved")));
  }
  thread.scrollTop = 0;
}

function closeStory() {
  if (!storyScreen) return;
  storyScreen = null;
  storyLayer.hidden = true;
  storyLayer.replaceChildren();
  app.inert = false;
}

function talkButton() {
  const node = el("button", { type: "button", class: "talk" }, t("holdToAnswer"));
  let phase = "ready"; // ready, opening, talking, sending
  let released = false;
  let limit = 0;

  const refresh = () => {
    node.disabled = phase === "sending" || (phase === "ready" && !soundIsIdle());
    node.classList.toggle("live", phase === "talking");
    node.textContent = phase === "talking" ? t("speakNow") : phase === "sending" ? t("sending") : t("holdToAnswer");
  };
  const press = async () => {
    if (phase !== "ready" || node.disabled) return;
    phase = "opening";
    released = false;
    try {
      await startRecording();
    } catch (error) {
      phase = "ready";
      refresh();
      return problem(error);
    }
    phase = "talking";
    refresh();
    limit = setTimeout(release, REPLY_SECONDS * 1000);
    if (released) await release(); // Let go while the phone was still asking for the microphone.
  };
  const release = async () => {
    released = true;
    if (phase !== "talking") return;
    clearTimeout(limit);
    phase = "sending";
    refresh();
    try {
      const audio = await toWav(await stopRecording(), REPLY_SECONDS);
      await (demo ? demo.reply(audio) : api("POST", `/${room.code}/replies`, { audio }));
    } catch (error) {
      problem(error);
    }
    phase = "ready";
    refresh();
  };

  node.addEventListener("pointerdown", (event) => {
    node.setPointerCapture(event.pointerId);
    press();
  });
  node.addEventListener("pointerup", release);
  node.addEventListener("pointercancel", release);
  node.addEventListener("contextmenu", (event) => event.preventDefault());
  node.addEventListener("keydown", (event) => {
    if (event.key === " " && !event.repeat) press();
  });
  node.addEventListener("keyup", (event) => event.key === " " && release());
  refresh();
  return { node, refresh };
}

// ---------- the end ----------

function showFinished() {
  const body = el("div", { class: "sheet" });
  show("finished", body, () => {
    const stories = room.keepsake;
    body.replaceChildren(
      el("h1", {}, t(demo ? "demoDone" : room.wins.full ? "theEnd" : "allDone")),
      el(
        "dl",
        { class: "winners" },
        PRIZES.filter((prize) => room.wins[prize]).map((prize) => el("div", {}, el("dt", {}, t(prize)), el("dd", {}, room.wins[prize].join(", ")))),
      ),
      el("h2", {}, t("keepsake")),
      stories.length === 0 ? el("p", {}, t("noStories")) : "",
      el(
        "ul",
        { class: "keepsake" },
        stories.map((story) =>
          el(
            "li",
            {},
            el("b", { class: "coin" }, String(story.number)),
            el("div", {}, keepsakeLine(story), story.replies.map((reply) => el("div", { class: "reply" }, keepsakeLine(reply)))),
          ),
        ),
      ),
      room.waiting > 0 ? el("p", {}, t("leftOver", { n: room.waiting })) : "",
      demo ? el("button", { class: "main", type: "button", onclick: () => location.assign("/") }, "Start your own family room") : "",
      ...(room.you.organiser && !demo
        ? [
            el(
              "label",
              { class: "tick" },
              el("input", { type: "checkbox", checked: room.keep, onchange: (event) => send({ type: "keep", keep: event.target.checked }) }),
              el("span", {}, "Keep these recordings after 7 days"),
            ),
            button("Play again", () => send({ type: "again" }), { class: "main" }),
          ]
        : []),
    );
  });
}

function keepsakeLine(clip) {
  return el(
    "div",
    {},
    el("b", {}, clip.speaker),
    el("p", {}, clip.subs[room.you.lang] ?? t("subsFailed")),
    el(
      "div",
      { class: "row" },
      button(t("hearAgain"), () => playClip(clip)),
      removeButton(clip),
    ),
  );
}

// ---------- start ----------

setSoundListeners(() => storyScreen?.refresh(), problem);

const code = location.pathname.match(/^\/r\/([A-Z]{6})$/)?.[1];
if (code) {
  session = store.get(`ghar:${code}`);
  session ? showRejoin() : showJoin(code);
} else {
  const script = await loadDemoScript();
  location.pathname === "/try" && script ? showDemoStart(script) : showHome(script);
}
