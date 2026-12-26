// The guided demo. It stands in for the server and sends the same messages, so a judge uses the real screens.
// Every sound and subtitle was saved in advance by make_demo.py: no key, no credit and no sign-up.

const BETWEEN_CALLS_MS = 5_200;
const FIRST_CALL_MS = 1_500;
const LEAD_MS = 300;
const HOST_LINE_MS = 5_000;
const LAST_LOOK_MS = 7_000;

export async function loadDemoScript() {
  const response = await fetch("/demo/demo.json");
  return response.headers.get("content-type")?.includes("json") ? response.json() : null;
}

const linesOf = (ticket) => ticket.map((row) => row.filter((n) => n !== 0));

function isComplete(ticket, called, prize) {
  const lines = linesOf(ticket);
  const all = (numbers) => numbers.every((n) => called.includes(n));
  if (prize === "firstFive") return lines.flat().filter((n) => called.includes(n)).length >= 5;
  if (prize === "full") return all(lines.flat());
  return all(lines[["top", "middle", "bottom"].indexOf(prize)]);
}

export function startDemo(script, lang, replyNote, deliver) {
  const called = [];
  const wins = {};
  const heard = []; // stories so far, each with its replies
  const ownVoices = new Map();
  let status = "playing";
  let timer = 0;

  const view = (clip, kind, parent = null) => ({ id: clip.id, kind, parent, speaker: clip.speaker, number: clip.number ?? null, subs: clip.subs });
  const sync = () => ({
    type: "sync",
    code: "DEMO",
    you: { id: "you", name: "You", lang, organiser: true },
    status,
    round: 1,
    ticket: script.ticket,
    called: [...called],
    players: [{ id: "you", name: "You", organiser: true }, ...script.players.map((name) => ({ id: name, name, organiser: false }))],
    wins: { ...wins },
    story: null,
    replies: [],
    keepsake: status === "finished" ? heard : null,
    waiting: 0,
    keep: false,
  });

  function next() {
    if (called.length === script.order.length) {
      status = "finished";
      deliver(sync());
      return;
    }
    const number = script.order[called.length];
    called.push(number);
    const story = script.stories.find((s) => s.number === number);
    deliver({ type: "call", number, count: called.length, at: Date.now() + LEAD_MS, story: story ? view(story, "story") : null });

    // The scripted player takes the first prize only if the judge leaves it open.
    if (called.length === script.rivalClaimsAt && !wins.firstFive) win("firstFive", script.players[0]);

    if (!story) {
      timer = setTimeout(next, called.length === script.order.length ? LAST_LOOK_MS : BETWEEN_CALLS_MS);
      return;
    }
    status = "story";
    heard.push({ ...view(story, "story"), replies: [] });
    if (story.reply) {
      timer = setTimeout(() => answer(view(story.reply, "reply", story.id)), HOST_LINE_MS + story.seconds * 1000 + 1_000);
    }
  }

  function answer(clip) {
    heard.at(-1).replies.push(clip);
    deliver({ type: "reply", clip });
  }

  function win(prize, name) {
    wins[prize] = [name];
    deliver({ type: "win", prize, name, own: name === "You", wins: { ...wins } });
  }

  function send(message) {
    if (message.type === "claim") {
      if (wins[message.prize]) return;
      if (isComplete(script.ticket, called, message.prize)) win(message.prize, "You");
      else deliver({ type: "claim", prize: message.prize, result: "wrong" });
    } else if (message.type === "pause" && status === "playing") {
      clearTimeout(timer);
      status = "paused";
      deliver({ type: "status", status });
    } else if ((message.type === "resume" && status === "paused") || (message.type === "continue" && status === "story")) {
      clearTimeout(timer);
      status = "playing";
      deliver({ type: "status", status });
      timer = setTimeout(next, FIRST_CALL_MS);
    }
  }

  /** The judge's own answer is played back on this phone only. It is never uploaded. */
  function reply(audio) {
    const id = `yours-${ownVoices.size + 1}`;
    ownVoices.set(id, audio);
    answer({ id, kind: "reply", parent: heard.at(-1).id, speaker: "You", own: true, number: null, subs: { [lang]: replyNote } });
  }

  async function voice(id) {
    if (ownVoices.has(id)) return ownVoices.get(id);
    const response = await fetch(`/demo/${id}.mp3`);
    if (!response.headers.get("content-type")?.startsWith("audio/")) throw new Error(`The demo recording ${id} is missing. Run make_demo.py.`);
    return response.blob();
  }

  deliver(sync());
  timer = setTimeout(next, FIRST_CALL_MS);
  return { send, reply, voice };
}
