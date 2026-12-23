/**
 * Tests for ChatSessionDO's resumable init. The DO classes run under plain
 * node via the cloudflare:workers stub (see hooks.mjs); the RouterDO is the
 * real implementation backed by in-memory storage fakes, and the Telegram
 * HTTP API is intercepted by stubbing globalThis.fetch.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatSessionDO } from "../src/session-do.ts";
import { RouterDO } from "../src/router-do.ts";
import worker from "../src/index.ts";

// ---- fakes ---------------------------------------------------------------

function fakeStorage() {
  const map = new Map<string, unknown>();
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async put(entries: string | Record<string, unknown>, value?: unknown): Promise<void> {
      if (typeof entries === "string") map.set(entries, value);
      else for (const [k, v] of Object.entries(entries)) map.set(k, v);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [k, v] of map) {
        if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, v as T);
      }
      return out;
    },
  };
}

function fakeCtx(id = "sess-1") {
  const sockets: unknown[] = [];
  const ctx = {
    id: { toString: () => id, name: id },
    storage: fakeStorage(),
    sockets,
    pending: undefined as Promise<unknown> | undefined,
    blockConcurrencyWhile(fn: () => Promise<void> | void) {
      ctx.pending = Promise.resolve(fn());
      return ctx.pending;
    },
    acceptWebSocket(ws: unknown) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets;
    },
  };
  return ctx;
}

type FakeCtx = ReturnType<typeof fakeCtx>;

/** Construct a session DO and let its constructor's storage load finish. */
async function makeSession(ctx: FakeCtx, env: Record<string, unknown>) {
  const do_ = new ChatSessionDO(ctx as never, env as never);
  await ctx.pending;
  return do_;
}

/** Real RouterDO over in-memory storage; tracks which routes were hit. */
function fakeRouter() {
  const hits: string[] = [];
  const router = new RouterDO(fakeCtx("router") as never, {} as never);
  return {
    router,
    hits,
    stub: {
      fetch(url: string, init?: RequestInit) {
        hits.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        return router.fetch(new Request(url, init));
      },
    },
  };
}

function fakeEnv(
  routerStub: { fetch: (u: string, i?: RequestInit) => Promise<Response> },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    INBOX_ADAPTER: "dev",
    ROUTER: {
      idFromName: () => ({ name: "router" }),
      get: () => routerStub,
    },
    ...extra,
  };
}

function fakeWs() {
  const sent: { type: string; data?: Record<string, unknown> }[] = [];
  return {
    sent,
    readyState: 1,
    send(payload: string) {
      sent.push(JSON.parse(payload));
    },
    close() {},
  };
}

const INIT = (name = "Ada", email = "ada@example.com") =>
  JSON.stringify({ type: "init", data: { name, email, page: "/" } });

/** Intercepts Telegram Bot API calls; handlers return the API envelope. */
function stubTelegram(
  handlers: Record<string, (payload: Record<string, unknown>) => Record<string, unknown>>,
) {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const match = url.match(/bot[^/]+\/(\w+)$/);
    assert.ok(match, `unexpected fetch in test: ${url}`);
    calls.push(match[1]);
    const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const body = handlers[match[1]]?.(payload) ?? { ok: true, result: {} };
    return Response.json(body);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

const TELEGRAM_ENV = {
  INBOX_ADAPTER: "telegram",
  TELEGRAM_BOT_TOKEN: "t",
  TELEGRAM_CHAT_ID: "-1001",
};

// ---- tests ---------------------------------------------------------------

test("init failure surfaces the upstream error and persists setup progress", async () => {
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 42 } }),
    sendMessage: () => ({ ok: false, description: "boom" }),
  });
  try {
    const ctx = fakeCtx();
    const do_ = await makeSession(ctx, fakeEnv(fakeRouter().stub, TELEGRAM_ENV));
    const ws = fakeWs();
    await do_.webSocketMessage(ws as never, INIT());

    const err = ws.sent.find((e) => e.type === "error");
    assert.ok(err, "expected an error frame");
    assert.match(String(err.data?.message), /Telegram sendMessage failed: boom/);

    // Progress survived to storage: topic created + registered, greet pending.
    const state = await ctx.storage.get<Record<string, unknown>>("state");
    assert.ok(state, "state must persist so a post-hibernation retry resumes");
    assert.equal(state.threadId, "42");
    assert.equal(state.registered, true);
    assert.equal(state.greeted, false);
  } finally {
    tg.restore();
  }
});

test("a DO restart resumes the failed step instead of recreating the topic", async () => {
  let greetFails = true;
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 42 } }),
    sendMessage: () => (greetFails ? { ok: false, description: "boom" } : { ok: true, result: {} }),
  });
  try {
    const ctx = fakeCtx();
    const routerFake = fakeRouter();
    const env = fakeEnv(routerFake.stub, TELEGRAM_ENV);
    const ws = fakeWs();
    await (await makeSession(ctx, env)).webSocketMessage(ws as never, INIT());

    greetFails = false;
    // Simulate hibernation: a fresh DO instance over the same storage.
    const restarted = await makeSession(ctx, env);
    await restarted.webSocketMessage(ws as never, INIT());

    const ready = ws.sent.find((e) => e.type === "ready");
    assert.ok(ready, "expected ready after retry");
    assert.deepEqual(
      tg.calls.filter((c) => c === "createForumTopic"),
      ["createForumTopic"],
      "topic must not be recreated on retry",
    );
    assert.deepEqual(
      tg.calls.filter((c) => c === "sendMessage"),
      ["sendMessage", "sendMessage"],
      "greeting retried exactly once",
    );
    assert.equal(
      routerFake.hits.filter((h) => h.includes("/register")).length,
      1,
      "register must not repeat after a restart",
    );
  } finally {
    tg.restore();
  }
});

test("same-DO retry resumes without duplicating completed steps", async () => {
  let greetFails = true;
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 7 } }),
    sendMessage: () => (greetFails ? { ok: false, description: "boom" } : { ok: true, result: {} }),
  });
  try {
    const ctx = fakeCtx();
    const do_ = await makeSession(ctx, fakeEnv(fakeRouter().stub, TELEGRAM_ENV));
    const ws = fakeWs();
    await do_.webSocketMessage(ws as never, INIT());
    assert.equal(ws.sent.filter((e) => e.type === "ready").length, 0);

    greetFails = false;
    await do_.webSocketMessage(ws as never, INIT());
    assert.ok(ws.sent.find((e) => e.type === "ready"));
    assert.deepEqual(tg.calls.filter((c) => c === "createForumTopic"), ["createForumTopic"]);
  } finally {
    tg.restore();
  }
});

test("visitor message failure keeps it out of history", async () => {
  const ctx = fakeCtx();
  const env = fakeEnv(fakeRouter().stub, TELEGRAM_ENV);
  let sends = 0;
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 55 } }),
    sendMessage: () =>
      ++sends === 1 ? { ok: true, result: {} } : { ok: false, description: "inbox down" },
  });
  const do_ = await makeSession(ctx, env);
  const ws = fakeWs();
  try {
    await do_.webSocketMessage(ws as never, INIT());
    assert.ok(ws.sent.find((e) => e.type === "ready"));
    await do_.webSocketMessage(
      ws as never,
      JSON.stringify({ type: "message", data: { text: "help" } }),
    );
    const err = ws.sent.filter((e) => e.type === "error").at(-1);
    assert.match(String(err?.data?.message), /Could not reach support inbox/);
    const history = await ctx.storage.get<unknown[]>("history");
    assert.equal(history?.length ?? 0, 0);
  } finally {
    tg.restore();
  }
});

test("telegram init replaces a registered dev thread for the same email", async () => {
  const routerFake = fakeRouter();
  const devCtx = fakeCtx("dev-session");
  const devSession = await makeSession(devCtx, fakeEnv(routerFake.stub));
  await devSession.webSocketMessage(fakeWs() as never, INIT());

  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 42 } }),
    sendMessage: () => ({ ok: true, result: {} }),
  });
  try {
    const tgSession = await makeSession(
      fakeCtx("telegram-session"),
      fakeEnv(routerFake.stub, TELEGRAM_ENV),
    );
    const ws = fakeWs();
    await tgSession.webSocketMessage(ws as never, INIT());

    assert.equal(tg.calls.filter((c) => c === "createForumTopic").length, 1);
    assert.ok(ws.sent.find((e) => e.type === "ready"));
    const byThread = await routerFake.stub.fetch("https://router/by-thread/42");
    assert.equal(
      ((await byThread.json()) as { sessionId: string }).sessionId,
      "telegram-session",
    );
  } finally {
    tg.restore();
  }
});

test("telegram re-init replaces a stored dev thread and sends messages to the new topic", async () => {
  const routerFake = fakeRouter();
  const ctx = fakeCtx();
  const devSession = await makeSession(ctx, fakeEnv(routerFake.stub));
  await devSession.webSocketMessage(fakeWs() as never, INIT());

  const sentThreads: unknown[] = [];
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 91 } }),
    sendMessage: (payload) => {
      sentThreads.push(payload.message_thread_id);
      return { ok: true, result: {} };
    },
  });
  try {
    const session = await makeSession(ctx, fakeEnv(routerFake.stub, TELEGRAM_ENV));
    const ws = fakeWs();
    await session.webSocketMessage(ws as never, INIT());
    assert.ok(ws.sent.find((e) => e.type === "ready"));
    assert.equal(tg.calls.filter((c) => c === "createForumTopic").length, 1);
    assert.deepEqual(sentThreads, [91]);
    const byThread = await routerFake.stub.fetch("https://router/by-thread/91");
    assert.equal(
      ((await byThread.json()) as { sessionId: string }).sessionId,
      ctx.id.toString(),
    );

    await session.webSocketMessage(
      ws as never,
      JSON.stringify({ type: "message", data: { text: "hello" } }),
    );
    assert.deepEqual(sentThreads, [91, 91]);
  } finally {
    tg.restore();
  }
});

/** Telegram-mode worker whose session namespace routes to in-memory DOs. */
function telegramWorld() {
  let topic = 70;
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: ++topic } }),
    sendMessage: () => ({ ok: true, result: {} }),
  });
  const sessions = new Map<string, ChatSessionDO>();
  const contexts = new Map<string, FakeCtx>();
  const env = fakeEnv(fakeRouter().stub, {
    ...TELEGRAM_ENV,
    TELEGRAM_WEBHOOK_SECRET: "s",
    CHAT_SESSIONS: {
      idFromString: (id: string) => id,
      get: (id: string) => ({
        fetch: (url: string, init?: RequestInit) =>
          sessions.get(id)!.fetch(new Request(url, init)),
      }),
    },
  });

  async function connect(sessionId: string, name = "Ada") {
    const ctx = contexts.get(sessionId) ?? fakeCtx(sessionId);
    contexts.set(sessionId, ctx);
    const do_ = await makeSession(ctx, env);
    sessions.set(sessionId, do_);
    const ws = fakeWs();
    ctx.sockets.length = 0;
    ctx.acceptWebSocket(ws);
    await do_.webSocketMessage(ws as never, INIT(name));
    const state = await ctx.storage.get<{ threadId: string }>("state");
    return {
      do_,
      ws,
      threadId: state!.threadId,
      ready: ws.sent.find((e) => e.type === "ready"),
      replies: () => ws.sent.filter((e) => e.type === "message").map((e) => e.data?.text),
      say: (text: string) =>
        do_.webSocketMessage(ws as never, JSON.stringify({ type: "message", data: { text } })),
    };
  }

  let updateId = 0;
  async function teamReply(threadId: string, text: string) {
    const res = await worker.fetch(
      new Request("https://chat.test/webhook/telegram", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
        body: JSON.stringify({
          update_id: ++updateId,
          message: {
            message_id: updateId,
            message_thread_id: Number(threadId),
            text,
            chat: { id: -1001 },
            from: { is_bot: false, first_name: "Sam" },
          },
        }),
      }),
      env as never,
    );
    assert.deepEqual(await res.json(), { ok: true });
  }

  return { tg, connect, teamReply };
}

test("another session with the same email gets its own thread and none of the first one's", async () => {
  const { tg, connect, teamReply } = telegramWorld();
  try {
    const first = await connect("first");
    await first.say("where is my order?");
    const second = await connect("second", "Mallory");

    assert.notEqual(second.threadId, first.threadId);
    assert.equal(tg.calls.filter((c) => c === "createForumTopic").length, 2);
    assert.deepEqual(second.ready?.data?.history, []);

    await teamReply(first.threadId, "for the first visitor");
    assert.deepEqual(second.replies(), []);
    assert.deepEqual((await connect("second", "Mallory")).ready?.data?.history, []);
  } finally {
    tg.restore();
  }
});

test("the first visitor keeps receiving replies and writing after the same email connects again", async () => {
  const { tg, connect, teamReply } = telegramWorld();
  try {
    const first = await connect("first");
    const second = await connect("second", "Mallory");

    await teamReply(first.threadId, "reply one");
    await first.say("thanks");
    assert.equal(first.ws.sent.at(-1)?.type, "sent");
    await teamReply(first.threadId, "reply two");

    assert.deepEqual(first.replies(), ["reply one", "reply two"]);
    assert.deepEqual(second.replies(), []);
  } finally {
    tg.restore();
  }
});

test("the same session keeps its thread on re-init and reconnect", async () => {
  const { tg, connect, teamReply } = telegramWorld();
  try {
    const first = await connect("first");
    await first.say("hello");
    await first.do_.webSocketMessage(first.ws as never, INIT());
    await connect("second", "Mallory");
    const again = await connect("first");

    assert.equal(again.threadId, first.threadId);
    assert.equal(again.ready?.data?.resumed, true);
    assert.equal(tg.calls.filter((c) => c === "createForumTopic").length, 2);
    await teamReply(first.threadId, "welcome back");
    assert.deepEqual(again.replies(), ["welcome back"]);
  } finally {
    tg.restore();
  }
});

test("dev adapter gives two sessions with one email different threads", async () => {
  const env = fakeEnv(fakeRouter().stub);
  const threadIds: string[] = [];
  for (const id of ["dev-1", "dev-2"]) {
    const ctx = fakeCtx(id);
    await (await makeSession(ctx, env)).webSocketMessage(fakeWs() as never, INIT());
    threadIds.push((await ctx.storage.get<{ threadId: string }>("state"))!.threadId);
  }
  assert.notEqual(threadIds[0], threadIds[1]);
});

test("concurrent inits on one session serialize and create one topic", async () => {
  const tg = stubTelegram({
    createForumTopic: () => ({ ok: true, result: { message_thread_id: 55 } }),
    sendMessage: () => ({ ok: true, result: {} }),
  });
  try {
    const ctx = fakeCtx();
    const do_ = await makeSession(ctx, fakeEnv(fakeRouter().stub, TELEGRAM_ENV));
    const ws1 = fakeWs();
    const ws2 = fakeWs();
    await Promise.all([
      do_.webSocketMessage(ws1 as never, INIT()),
      do_.webSocketMessage(ws2 as never, INIT()),
    ]);
    assert.deepEqual(
      tg.calls.filter((c) => c === "createForumTopic"),
      ["createForumTopic"],
      "racing inits must not create two topics",
    );
    assert.deepEqual(tg.calls.filter((c) => c === "sendMessage"), ["sendMessage"]);
    assert.ok(ws1.sent.find((e) => e.type === "ready"));
    assert.ok(ws2.sent.find((e) => e.type === "ready"));
  } finally {
    tg.restore();
  }
});

test("malformed frames get an error instead of a hang", async () => {
  const ctx = fakeCtx();
  const do_ = await makeSession(ctx, fakeEnv(fakeRouter().stub));
  const ws = fakeWs();
  await do_.webSocketMessage(ws as never, "not json{");
  assert.equal(ws.sent.at(-1)?.type, "error");
  assert.match(String(ws.sent.at(-1)?.data?.message), /Malformed/);
});

test("dev adapter init reports ready and registers the session", async () => {
  const ctx = fakeCtx();
  const router = fakeRouter();
  const do_ = await makeSession(ctx, fakeEnv(router.stub));
  const ws = fakeWs();
  await do_.webSocketMessage(ws as never, INIT());

  const ready = ws.sent.find((e) => e.type === "ready");
  assert.ok(ready);
  assert.equal(ready.data?.sessionId, "sess-1");
  const state = await ctx.storage.get<{ threadId: string }>("state");
  assert.ok(state?.threadId.startsWith("dev-"));
  const sessions = await router.router.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].email, "ada@example.com");
});
