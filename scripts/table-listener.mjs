/**
 * Table Listener — Foundry side.
 *
 * The active GM's browser opens a WebSocket to the listener on the same PC
 * (ws://localhost:<port>, listener/listen.mjs) and sends it every chat line that
 * one of the chosen players writes. The listener prints each line; a Claude Code
 * session watches that output, acts with the Familiar tools and answers in chat.
 *
 * One way only: nothing the listener sends is ever run here. Players never
 * connect. Lines written while the listener is down are kept for a few minutes
 * and sent when it comes back.
 *
 * Read aloud (1.1.0): with "Read typed lines aloud" on, every browser at the
 * table speaks those same lines itself, with the voices built into the browser,
 * the moment the chat message arrives. No listener, Claude session or API key
 * is involved in that part.
 */

const MOD = "table-listener";
const LOG = "Table Listener |";
const KEEP_MAX = 20;            // lines kept while the listener is away
const KEEP_MS = 10 * 60 * 1000; // ... and for how long
const TEXT_MAX = 1000;
const SPEAK_MAX = 300;          // characters read aloud per line

let socket = null;
let reconnectTimer = null;
let backoff = 2000;
let wasOpen = false;
let stopping = false;
let forwarding = false; // what mayForward() said when the connection was last set up
const waiting = [];

/* -------------------------------------------- */
/*  Settings                                    */
/* -------------------------------------------- */

Hooks.once("init", () => {
  const world = (key, data) => game.settings.register(MOD, key, { scope: "world", config: true, onChange: () => restart(), ...data });
  world("enabled", {
    name: "Enable Table Listener",
    hint: "Send the chosen players' chat lines to the listener on the GM's PC. Only the GM's browser connects.",
    type: Boolean,
    default: false
  });
  world("players", {
    name: "Players to listen to",
    hint: "User names, separated by commas (for example: Sam, Robin). Only chat lines from these users are sent. Empty = nobody.",
    type: String,
    default: ""
  });
  world("trigger", {
    name: "Trigger",
    hint: "Only lines that start with this text are sent, and the trigger is cut off. Default: ! (so \"!give me a torch\"). Leave empty to send every line these players write.",
    type: String,
    default: "!"
  });
  world("port", {
    name: "Listener port",
    hint: "Must match the port of listen.mjs (default 30312).",
    type: Number,
    default: 30312
  });
  game.settings.register(MOD, "speak", {
    name: "Read typed lines aloud",
    hint: "Everyone at the table hears the chosen players' lines that start with the trigger. Each browser speaks for itself, so it is free and almost instant. Works without the listener.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => { if (!speakingOn()) stopSpeaking(); restart(); }
  });
  game.settings.register(MOD, "speakVoice", {
    name: "Voice",
    hint: "Part of a browser voice name, for example: Guy, Ryan, David. Voices differ per browser and computer; where it is missing, a standard English voice is used. Empty = automatic.",
    scope: "world",
    config: true,
    type: String,
    default: ""
  });
  game.settings.register(MOD, "speakRate", {
    name: "Speaking speed",
    hint: "1 is normal.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0.5, max: 2, step: 0.1 },
    default: 1.1
  });
  game.settings.register(MOD, "speakVolume", {
    name: "Read-aloud volume (this browser)",
    hint: "0 turns the voice off for you only.",
    scope: "client",
    config: true,
    type: Number,
    range: { min: 0, max: 1, step: 0.05 },
    default: 0.8,
    onChange: (v) => { if (!v) stopSpeaking(); }
  });
  game.settings.register(MOD, "notify", {
    name: "Show connection notifications",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });
});

Hooks.once("ready", () => {
  game.modules.get(MOD).api = { status, restart, voices, testVoice };
  warmUpVoices();
  Hooks.on("createChatMessage", onChatMessage);
  // The active GM can change when a GM logs in or out: re-check who forwards. A player joining
  // or leaving changes nothing, so the connection is only touched when the answer changes.
  Hooks.on("userConnected", () => setTimeout(() => { if (mayForward() !== forwarding) restart(); }, 500));
  forwarding = mayForward();
  if (forwarding) connect();
});

/* -------------------------------------------- */
/*  Chat                                        */
/* -------------------------------------------- */

function setting(key) {
  return game.settings.get(MOD, key);
}

/** One GM browser forwards, so a second GM login does not send every line twice. */
function mayForward() {
  return Boolean(game.user?.isGM && game.users.activeGM?.isSelf && setting("enabled"));
}

function allowedPlayers() {
  return String(setting("players") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function plainText(html) {
  const div = document.createElement("div");
  div.innerHTML = String(html ?? "");
  return (div.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** The line without its trigger, or null when this message is not one of the chosen players' lines. */
function typedLine(message) {
  const author = message.author;
  if (!author || author.isGM || message.isRoll) return null;
  const allowed = allowedPlayers();
  if (!allowed.includes(author.name.toLowerCase()) && !allowed.includes(author.id.toLowerCase())) return null;

  let text = plainText(message.content);
  const trigger = String(setting("trigger") ?? "").trim();
  if (trigger) {
    if (!text.toLowerCase().startsWith(trigger.toLowerCase())) return null;
    text = text.slice(trigger.length).trim();
  }
  return text || null;
}

function onChatMessage(message) {
  const speak = speakingOn();
  const forward = mayForward();
  if (!speak && !forward) return;
  const text = typedLine(message);
  if (!text) return;
  // A whisper reaches every browser but is only visible to some: never speak it to the others.
  if (speak && message.visible) sayAloud(text);
  if (!forward) return;

  const author = message.author;
  waiting.push({
    type: "chat",
    id: message.id,
    user: author.name,
    character: author.character?.name ?? null,
    speaker: message.speaker?.alias ?? null,
    whisper: (message.whisper?.length ?? 0) > 0,
    text: text.slice(0, TEXT_MAX),
    time: Date.now()
  });
  while (waiting.length > KEEP_MAX) waiting.shift();
  flush();
}

function flush() {
  if (socket?.readyState !== WebSocket.OPEN) return;
  const cutoff = Date.now() - KEEP_MS;
  while (waiting.length) {
    const line = waiting.shift();
    if (line.time >= cutoff) socket.send(JSON.stringify(line));
  }
}

/* -------------------------------------------- */
/*  Read aloud                                  */
/* -------------------------------------------- */

const synth = globalThis.speechSynthesis ?? null;
const speaking = new Set(); // keeps utterances alive: Chrome drops events of collected ones
let retryArmed = false;

function speakingOn() {
  return Boolean(synth && setting("speak"));
}

/** Browsers load their voice list in the background; asking early avoids a wait on the first line. */
function warmUpVoices() {
  if (!synth) return;
  synth.getVoices();
  synth.addEventListener?.("voiceschanged", () => synth.getVoices());
}

function voices() {
  return (synth?.getVoices() ?? []).map((v) => `${v.name} [${v.lang}]${v.localService ? "" : " online"}`);
}

function pickVoice(wanted = setting("speakVoice")) {
  const all = synth.getVoices();
  const name = String(wanted ?? "").trim().toLowerCase();
  const match = name && all.find((v) => v.name.toLowerCase().includes(name));
  if (match) return match;
  const lang = (v) => v.lang.replace("_", "-").toLowerCase();
  // Voices on this computer start sooner than online ones.
  const ranked = ["en-us", "en-gb"].flatMap((l) => all.filter((v) => lang(v) === l));
  return ranked.find((v) => v.localService) ?? ranked[0] ?? null;
}

function sayAloud(text, wanted) {
  const volume = Number(setting("speakVolume"));
  if (!synth || !(volume > 0)) return;
  const line = new SpeechSynthesisUtterance(text.slice(0, SPEAK_MAX));
  const voice = pickVoice(wanted);
  if (voice) line.voice = voice;
  line.lang = voice?.lang ?? "en-US";
  line.rate = Number(setting("speakRate")) || 1;
  line.volume = volume;
  line.addEventListener("end", () => speaking.delete(line));
  line.addEventListener("error", (event) => {
    speaking.delete(line);
    if (event.error === "not-allowed") retryAfterClick(text, wanted);
    else if (!["canceled", "interrupted"].includes(event.error)) console.warn(LOG, "could not read a line aloud:", event.error);
  });
  speaking.add(line);
  synth.speak(line); // the browser queues lines itself, so they never overlap
}

/** A browser stays silent until the page has been clicked once; say the latest line then. */
let retryLine = null;
function retryAfterClick(text, wanted) {
  retryLine = [text, wanted];
  if (retryArmed) return;
  retryArmed = true;
  if (setting("notify")) ui.notifications.info("Table Listener: click anywhere to allow the voice in this browser.");
  document.addEventListener("pointerdown", () => {
    retryArmed = false;
    const [t, w] = retryLine;
    retryLine = null;
    sayAloud(t, w);
  }, { once: true });
}

function stopSpeaking() {
  synth?.cancel();
  speaking.clear();
}

/** For the GM: game.modules.get("table-listener").api.testVoice("Hello", "Guy") plays in this browser only. */
function testVoice(text = "Nice to meet you.", wanted) {
  sayAloud(text, wanted);
  return pickVoice(wanted)?.name ?? null;
}

/* -------------------------------------------- */
/*  Connection                                  */
/* -------------------------------------------- */

function notify(message, level = "info") {
  console.log(LOG, message);
  if (setting("notify")) ui.notifications[level](`Table Listener: ${message}`);
}

function status() {
  return {
    enabled: setting("enabled"),
    forwarding: mayForward(),
    players: allowedPlayers(),
    trigger: setting("trigger"),
    port: setting("port"),
    speak: speakingOn(),
    connected: socket?.readyState === WebSocket.OPEN,
    waiting: waiting.length
  };
}

function connect() {
  if (!mayForward()) return;
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  clearTimeout(reconnectTimer);
  stopping = false;

  const url = `ws://localhost:${setting("port")}`;
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    console.warn(LOG, "could not open socket", err);
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.addEventListener("open", () => {
    backoff = 2000;
    wasOpen = true;
    ws.send(JSON.stringify({
      type: "hello",
      module: game.modules.get(MOD)?.version ?? "?",
      world: game.world.id,
      user: game.user.name,
      players: allowedPlayers(),
      trigger: String(setting("trigger") ?? ""),
      speak: speakingOn()
    }));
    notify(`connected to ${url}`);
    flush();
  });

  ws.addEventListener("close", () => {
    if (socket === ws) socket = null;
    if (stopping) return;
    if (wasOpen) notify("listener gone, will retry", "warn");
    wasOpen = false;
    scheduleReconnect();
  });

  ws.addEventListener("error", () => { /* the close event follows */ });
}

function disconnect() {
  stopping = true;
  clearTimeout(reconnectTimer);
  try { socket?.close(); } catch (_) { /* ignore */ }
  socket = null;
  wasOpen = false;
}

function restart() {
  disconnect();
  forwarding = mayForward();
  if (forwarding) setTimeout(connect, 250);
}

function scheduleReconnect() {
  if (stopping || !mayForward()) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}
