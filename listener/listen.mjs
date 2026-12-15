#!/usr/bin/env node
/**
 * Table Listener — PC side.
 *
 * Hosts a WebSocket on 127.0.0.1 that the Table Listener module in the GM's
 * Foundry browser connects to, and prints one line per chat message it sends:
 *
 *   FOUNDRY CHAT id=<message id> from=<user> as=<character> [whisper]: <text>
 *
 * A Claude Code session runs this as a background watcher and reads the lines.
 * Nothing is ever sent back to Foundry except the WebSocket handshake.
 *
 * Only pages from the origins in config.json (next to this file) may connect,
 * so no other website open in the browser can feed lines to the session.
 *
 *   TABLE_LISTENER_PORT   port (default 30312, or "port" in config.json)
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULTS = { port: 30312, origins: ["http://localhost:30000"] };
let config = DEFAULTS;
try {
  config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(HERE, "config.json"), "utf8")) };
} catch (err) {
  if (err.code !== "ENOENT") { console.log(`TABLE LISTENER could not read config.json: ${err.message}`); process.exit(1); }
}
const PORT = Number(process.env.TABLE_LISTENER_PORT || config.port);
const ORIGINS = config.origins.map((o) => String(o).toLowerCase().replace(/\/+$/, ""));
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 64 * 1024;

const say = (text) => console.log(text);
/** Player-written text goes on ONE line, so it cannot fake a second event line. */
const CONTROL = new RegExp("[\\x00-\\x1f\\x7f" + String.fromCharCode(0x2028, 0x2029) + "]+", "g");
const oneLine = (value, max) => String(value ?? "").replace(CONTROL, " ").trim().slice(0, max);
const word = (value) => oneLine(value, 60).replace(/[=:\s]+/g, "_") || "-";

const seen = new Set();      // message ids already printed (the module re-sends after a reconnect)
const refused = new Set();   // origins already reported, one line each

function onMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  if (msg?.type === "hello") {
    say(`TABLE LISTENER foundry connected world=${word(msg.world)} gm=${word(msg.user)} players=${word((msg.players ?? []).join(","))} trigger=${word(msg.trigger)} readaloud=${msg.speak ? "foundry" : "off"}`);
    return;
  }
  if (msg?.type !== "chat" || typeof msg.id !== "string") return;
  if (seen.has(msg.id)) return;
  seen.add(msg.id);
  if (seen.size > 500) seen.delete(seen.values().next().value);
  const text = oneLine(msg.text, 1000);
  if (!text) return;
  say(`FOUNDRY CHAT id=${word(msg.id)} from=${word(msg.user)} as=${word(msg.character ?? msg.speaker)}${msg.whisper ? " whisper" : ""}: ${text}`);
}

/* Minimal RFC 6455 receiver: text frames in, pong and close out. */
function attach(socket) {
  let buffer = Buffer.alloc(0);
  let parts = [];
  const frame = (opcode, payload) => socket.write(Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]));
  socket.on("error", () => socket.destroy());
  socket.on("end", () => socket.end()); // http sockets stay half-open unless closed here
  socket.on("close", () => say("TABLE LISTENER foundry disconnected"));
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        socket.destroy(); // far over MAX_FRAME
        return;
      }
      if (!masked || len > MAX_FRAME) { socket.destroy(); return; }
      if (buffer.length < offset + 4 + len) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(offset + 4 + len);

      if (opcode === 0x8) { frame(0x8, payload.subarray(0, 2)); socket.end(); return; }
      if (opcode === 0x9) { frame(0xA, payload.subarray(0, 125)); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        parts.push(payload);
        if (parts.reduce((n, p) => n + p.length, 0) > MAX_FRAME) { socket.destroy(); return; }
        if (fin) { const text = Buffer.concat(parts).toString("utf8"); parts = []; onMessage(text); }
        continue;
      }
      socket.destroy();
      return;
    }
  });
}

const server = http.createServer((req, res) => {
  res.writeHead(426, { "Content-Type": "text/plain" });
  res.end("Table Listener: WebSocket endpoint for the Foundry module.");
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const origin = String(req.headers.origin ?? "").toLowerCase().replace(/\/+$/, "");
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || !key) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  if (!ORIGINS.includes(origin)) {
    if (!refused.has(origin) && refused.size < 20) {
      refused.add(origin);
      say(`TABLE LISTENER refused a connection from origin ${oneLine(origin, 120) || "(none)"}; if that is the Foundry address, add it to "origins" in ${path.join(HERE, "config.json")} and restart the listener`);
    }
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  attach(socket);
});

server.on("error", (err) => {
  say(err.code === "EADDRINUSE"
    ? `TABLE LISTENER port ${PORT} is already in use: another listener is running (another Claude session?). Not started.`
    : `TABLE LISTENER error: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => say(`TABLE LISTENER ready on ws://127.0.0.1:${PORT} (allowed: ${ORIGINS.join(", ")})`));
