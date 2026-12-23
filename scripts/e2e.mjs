#!/usr/bin/env node
/**
 * End-to-end smoke test against `wrangler dev` (default http://localhost:8787).
 *
 *   npm run dev        # in one shell, INBOX_ADAPTER=dev
 *   npm run e2e        # in another
 *
 * Covers: init -> ready -> visitor message -> dev agent reply -> reconnect
 * resume with history -> same email in a new session stays separate.
 */
const BASE = process.env.WORKER_URL ?? "http://localhost:8787";
const WS = BASE.replace(/^http/, "ws");

const fail = (msg) => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};

const once = (ws, type, timeoutMs = 8000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
    const handler = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === type) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler);
        resolve(data.data);
      }
      if (data.type === "error") {
        clearTimeout(timer);
        reject(new Error(`server error: ${data.data?.message}`));
      }
    };
    ws.addEventListener("message", handler);
  });

const open = (url) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws connect failed"));
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- visitor connects and initialises --------------------------------------
const ws = await open(`${WS}/api/ws`);
const readyP = once(ws, "ready");
ws.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester", email: "e2e@example.com", page: "/" },
}));
const ready = await readyP;
if (!ready.sessionId) fail("no sessionId in ready");
console.log("init -> ready, sessionId", ready.sessionId.slice(0, 12) + "…");

// --- visitor sends a message -------------------------------------------------
const sentP = once(ws, "sent");
ws.send(JSON.stringify({ type: "message", data: { text: "hello from e2e" } }));
await sentP;
console.log("visitor message acked");

// --- agent replies via the dev endpoint --------------------------------------
const inboundP = once(ws, "message");
const replyRes = await fetch(`${BASE}/api/dev/thread/${ready.sessionId}/reply`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hi visitor, agent here", agentName: "E2E Agent" }),
});
if (!replyRes.ok) fail(`dev reply endpoint ${replyRes.status}`);
const agentMsg = await inboundP;
if (agentMsg.text !== "hi visitor, agent here") fail("agent text mismatch");
console.log("agent reply delivered over websocket");

// --- reconnect + resume ------------------------------------------------------
ws.close();
await sleep(300);
const ws2 = await open(`${WS}/api/ws?session=${ready.sessionId}`);
const ready2P = once(ws2, "ready");
ws2.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester", email: "e2e@example.com" },
}));
const ready2 = await ready2P;
if (!ready2.resumed) fail("expected resumed=true");
const texts = (ready2.history ?? []).map((m) => m.text);
if (!texts.includes("hello from e2e") || !texts.includes("hi visitor, agent here")) {
  fail("history replay missing messages: " + JSON.stringify(texts));
}
console.log("resume replayed history:", texts.length, "messages");
ws2.close();

// --- same email, different session --------------------------------------------
const first = await open(`${WS}/api/ws?session=${ready.sessionId}`);
const firstReadyP = once(first, "ready");
first.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester", email: "e2e@example.com" },
}));
await firstReadyP;

const other = await open(`${WS}/api/ws`);
const otherReadyP = once(other, "ready");
other.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester Again", email: "e2e@example.com" },
}));
const otherReady = await otherReadyP;
if (otherReady.sessionId === ready.sessionId) fail("expected a different session");
if (otherReady.history?.length !== 0) fail("second session received history");

const sessions = await fetch(`${BASE}/api/dev/sessions`).then((r) => r.json());
const threadOf = (id) => sessions.find((s) => s.sessionId === id)?.threadId;
if (!threadOf(ready.sessionId) || !threadOf(otherReady.sessionId)) fail("session missing from list");
if (threadOf(ready.sessionId) === threadOf(otherReady.sessionId)) fail("sessions share a thread");

const leaked = [];
other.addEventListener("message", (ev) => leaked.push(ev.data));
const firstInboundP = once(first, "message");
const secondReplyRes = await fetch(`${BASE}/api/dev/thread/${ready.sessionId}/reply`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "for the first session", agentName: "E2E Agent" }),
});
if (!secondReplyRes.ok) fail(`dev reply endpoint ${secondReplyRes.status}`);
if ((await firstInboundP).text !== "for the first session") fail("first session missed its reply");
await sleep(500);
if (leaked.length) fail("second session received the first session's reply");
console.log("same email, separate threads:", otherReady.sessionId.slice(0, 12) + "…");
first.close();
other.close();

console.log("\nAll e2e checks passed.");
process.exit(0);
