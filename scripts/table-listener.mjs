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
 */

const MOD = "table-listener";
const LOG = "Table Listener |";
const KEEP_MAX = 20;            // lines kept while the listener is away
const KEEP_MS = 10 * 60 * 1000; // ... and for how long
const TEXT_MAX = 1000;

let socket = null;
let reconnectTimer = null;
let backoff = 2000;
let wasOpen = false;
let stopping = false;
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
  game.settings.register(MOD, "notify", {
    name: "Show connection notifications",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });
});

Hooks.once("ready", () => {
  game.modules.get(MOD).api = { status, restart };
  Hooks.on("createChatMessage", onChatMessage);
  // The active GM can change when a GM logs in or out: re-check who forwards.
  Hooks.on("userConnected", () => setTimeout(restart, 500));
  if (mayForward()) connect();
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

function onChatMessage(message) {
  if (!mayForward()) return;
  const author = message.author;
  if (!author || author.isGM) return;
  const allowed = allowedPlayers();
  if (!allowed.includes(author.name.toLowerCase()) && !allowed.includes(author.id.toLowerCase())) return;
  if (message.isRoll) return;

  let text = plainText(message.content);
  const trigger = String(setting("trigger") ?? "").trim();
  if (trigger) {
    if (!text.toLowerCase().startsWith(trigger.toLowerCase())) return;
    text = text.slice(trigger.length).trim();
  }
  if (!text) return;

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
      trigger: String(setting("trigger") ?? "")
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
  if (mayForward()) setTimeout(connect, 250);
}

function scheduleReconnect() {
  if (stopping || !mayForward()) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}
