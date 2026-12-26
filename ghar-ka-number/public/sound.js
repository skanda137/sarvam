// One audio element plays everything, in order. Phones allow it once the player has tapped a button.

const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=";
const RATE = 16_000;

const element = new Audio();
const queue = [];
let current = null;
let held = false;
let onIdleChange = () => {};
let onProblem = () => {};

export function setSoundListeners(idleChange, problem) {
  onIdleChange = idleChange;
  onProblem = problem;
}

/** Must run inside a tap. */
export function unlockSound() {
  element.src = SILENCE;
  element.play().catch(() => {});
}

export const soundIsIdle = () => current === null && queue.length === 0;

/** item: { id, load(): Promise<url>, at?: local time in ms, isStale?(), onStart?() } */
export function enqueue(item) {
  queue.push(item);
  run();
}

export function dropSound(id) {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].id === id) queue.splice(i, 1);
  if (current?.id === id) element.pause();
}

export function clearSound() {
  queue.length = 0;
  if (current) element.pause();
}

async function run() {
  if (current || held || queue.length === 0) return;
  current = queue.shift();
  onIdleChange();
  try {
    const url = await current.load();
    const wait = (current.at ?? 0) - Date.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    current.onStart?.();
    if (!current.isStale?.()) await playToEnd(url);
  } catch (error) {
    onProblem(error);
  } finally {
    current = null;
    onIdleChange();
    run();
  }
}

function playToEnd(url) {
  return new Promise((done, fail) => {
    // A natural end fires "pause" and then "ended". Waiting for "ended" keeps that second event off the next clip.
    element.onended = () => done();
    element.onpause = () => element.ended || done();
    element.onerror = () => fail(new Error("This phone could not play that recording."));
    element.src = url;
    element.play().catch(fail);
  });
}

// ---------- microphone ----------

let recorder = null;

// The microphone's raw samples are kept and saved as WAV. MediaRecorder's WebM could not always be
// decoded again by the same browser ("Unable to decode audio data"), so it is not used.
export async function startRecording() {
  held = true;
  // Made inside the tap, before any wait, so phones let it run.
  const context = new AudioContext();
  context.resume();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const source = context.createMediaStreamSource(stream);
    const tap = context.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    tap.onaudioprocess = (event) => chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    source.connect(tap);
    tap.connect(context.destination); // Needed for it to run. Its output stays silent.
    recorder = { stream, context, chunks };
  } catch (error) {
    context.close();
    held = false;
    run();
    if (error.name === "NotAllowedError") throw new Error("Allow the microphone in your browser settings, then try again.");
    throw error;
  }
}

export async function stopRecording() {
  const { stream, context, chunks } = recorder;
  recorder = null;
  // Closing the microphone returns playback to the loudspeaker.
  stream.getTracks().forEach((track) => track.stop());
  await context.close();
  held = false;
  run();
  const samples = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    samples.set(chunk, at);
    at += chunk.length;
  }
  return pcmToWav(samples, context.sampleRate, 1);
}

function pcmToWav(samples, rate, gain) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, value) => [...value].forEach((char, i) => view.setUint8(at + i, char.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample * gain)) * 32767, true));
  return new Blob([view], { type: "audio/wav" });
}

/** Turns any recording this phone can read into a 16 kHz mono WAV that every phone and Saaras can read. */
export async function toWav(blob, maxSeconds) {
  const context = new AudioContext();
  let decoded;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } catch (error) {
    if (blob.size === 0) throw new Error("The microphone gave no sound. Check that no other app is using it and that Windows allows this browser to use it.");
    // The type, size and browser error say why, so a failure here can be fixed instead of guessed at.
    console.error("Could not decode", blob.type, blob.size, error);
    throw new Error(`This device cannot read that recording (${blob.type || "unknown type"}, ${blob.size} bytes: ${error?.message || error?.name}). Try another browser, or add the file from an Android phone.`);
  } finally {
    context.close();
  }
  if (decoded.duration < 0.5) throw new Error("That was too short. Hold the button while you speak.");
  // Stopping a recording takes a moment, so a small overrun is trimmed instead of refused.
  if (decoded.duration > maxSeconds + 0.5) {
    throw new Error(`That recording is ${Math.round(decoded.duration)} seconds long. Keep it under ${maxSeconds}.`);
  }

  const offline = new OfflineAudioContext(1, Math.floor(Math.min(decoded.duration, maxSeconds) * RATE), RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);

  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak < 0.002) throw new Error("That recording is silent. Check the microphone and try again.");
  return pcmToWav(samples, RATE, Math.min(0.95 / peak, 8));
}
