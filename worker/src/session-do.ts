/**
 * ChatSessionDO — one Durable Object per chat session. Owns the visitor's
 * WebSocket (with hibernation, so sessions survive Worker restarts), the
 * thread id in the team inbox, and a replayable message history.
 */

import { DurableObject } from "cloudflare:workers";
import type { ChatMessage, ClientEvent, Env, ServerEvent, VisitorInfo } from "./types.ts";
import { validateMessageText, validateVisitor } from "./validate.ts";
import { devAdapter } from "./adapters/dev.ts";
import { telegramAdapter } from "./adapters/telegram.ts";
import type { InboxAdapter } from "./adapters/types.ts";

const HISTORY_LIMIT = 100;

interface StoredState {
  user: VisitorInfo;
  threadId: string | null;
  createdAt: number;
  // Setup progress flags so a failed init can retry each step without
  // duplicating work (e.g. creating a second inbox topic).
  registered: boolean; // RouterDO knows sessionId/threadId/email
  greeted: boolean;    // greeting/context message posted to the thread
}

function adapterFor(env: Env): InboxAdapter {
  return env.INBOX_ADAPTER === "telegram" ? telegramAdapter : devAdapter;
}

export class ChatSessionDO extends DurableObject<Env> {
  private state: StoredState | null = null;
  private history: ChatMessage[] = [];
  // Serializes init handling — two sockets racing init on one session must
  // not both run setup (duplicate inbox topics, double greetings).
  private initChain: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<StoredState>("state")) ?? null;
      this.history = (await ctx.storage.get<ChatMessage[]>("history")) ?? [];
    });
  }

  // ---- helpers ----------------------------------------------------------

  private send(ws: WebSocket | undefined, event: ServerEvent) {
    if (!ws) return;
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // socket already closing; hibernation will drop it
    }
  }

  private sockets(): WebSocket[] {
    return this.ctx.getWebSockets();
  }

  private broadcast(event: ServerEvent): number {
    const payload = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.sockets()) {
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        // dead socket; hibernation GCs it
      }
    }
    return delivered;
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put({
      state: this.state,
      history: this.history.slice(-HISTORY_LIMIT),
    });
  }

  private routerStub(): DurableObjectStub {
    return this.env.ROUTER.get(this.env.ROUTER.idFromName("router"));
  }

  private async appendHistory(msg: ChatMessage): Promise<void> {
    this.history.push(msg);
    if (this.history.length > HISTORY_LIMIT) {
      this.history = this.history.slice(-HISTORY_LIMIT);
    }
    await this.persist();
  }

  private async verifyTurnstile(token: string | undefined): Promise<boolean> {
    const secret = this.env.TURNSTILE_SECRET_KEY;
    if (!secret) return true; // flag off
    if (!token) return false;
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, response: token }),
    });
    const body = (await res.json()) as { success: boolean };
    return body.success === true;
  }

  // ---- websocket events -------------------------------------------------

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    let event: ClientEvent;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      this.send(ws, { type: "error", data: { message: "Malformed message." } });
      return;
    }

    try {
      if (event.type === "init") {
        // Queue behind any in-flight init so the loser sees a complete state
        // and resumes instead of duplicating setup work.
        this.initChain = this.initChain.then(async () => {
          try {
            await this.handleInit(ws, event.data);
          } catch (err) {
            console.error("handling init failed", err);
            this.send(ws, {
              type: "error",
              data: { message: "Something went wrong. Try again." },
            });
          }
        });
        await this.initChain;
      } else if (event.type === "message") {
        await this.handleVisitorMessage(ws, event.data?.text);
      }
    } catch (err) {
      console.error(`handling ${event.type} failed`, err);
      this.send(ws, { type: "error", data: { message: "Something went wrong. Try again." } });
    }
  }

  override async webSocketClose() {
    // Nothing to persist on close; hibernation keeps state.
  }

  override async webSocketError() {
    // Same — errors just drop the socket.
  }

  private async handleInit(
    ws: WebSocket,
    data: { name: string; email: string; page?: string; turnstileToken?: string },
  ) {
    const checked = validateVisitor(data);
    if (!checked.ok || !checked.value) {
      this.send(ws, { type: "error", data: { message: checked.error ?? "Invalid details." } });
      return;
    }

    // This DO already holds an initialised session -> the client is resuming.
    // Resume skips the human check (the widget has no fresh token) and keeps
    // the stored visitor identity.
    const resumed = this.state !== null;
    if (!resumed && !(await this.verifyTurnstile(data.turnstileToken))) {
      this.send(ws, { type: "error", data: { message: "Human check failed. Try again." } });
      return;
    }

    const sessionId = this.ctx.id.toString();
    const adapter = adapterFor(this.env);
    this.state = {
      // Latest form values win everywhere: a resume re-sends the stored ones,
      // and an edited resubmit carries the correction into register/greet so
      // the router mapping, greeting, and history all show one identity.
      user: checked.value,
      threadId: this.state?.threadId ?? null,
      createdAt: this.state?.createdAt ?? Date.now(),
      // Pre-flag persisted state: a stored threadId was registered+greeted
      // when it was created under the previous schema.
      registered: this.state?.registered ?? Boolean(this.state?.threadId),
      greeted: this.state?.greeted ?? Boolean(this.state?.threadId),
    };
    if (this.state.threadId && !adapter.ownsThread(this.state.threadId)) {
      this.state.threadId = null;
      this.state.registered = false;
      this.state.greeted = false;
    }

    // Setup runs as resumable steps; on failure we report it and keep whatever
    // progress state holds, so a retry continues where it stopped instead of
    // duplicating work (e.g. a second inbox topic, a lost greeting).
    try {
      const router = this.routerStub();

      // Thread: keep the stored one, else create a new one via the adapter.
      if (!this.state.threadId) {
        this.state.threadId = await adapter.ensureThread(this.env, sessionId, checked.value);
        this.state.greeted = false;
      }

      if (!this.state.registered) {
        await router.fetch("https://router/register", {
          method: "POST",
          body: JSON.stringify({ sessionId, user: checked.value, threadId: this.state.threadId }),
        });
        this.state.registered = true;
      }

      if (!this.state.greeted && adapter.greet) {
        await adapter.greet(this.env, this.state.threadId!, checked.value);
        this.state.greeted = true;
      }
    } catch (err) {
      // Persist whatever progress this attempt made — the DO may hibernate
      // before the visitor resubmits, and an unpersisted threadId would
      // restart setup from scratch (duplicate inbox topic, lost greeting).
      try {
        await this.persist();
      } catch {
        // keep the original setup error for the report below
      }
      this.send(ws, {
        type: "error",
        data: { message: `Could not start chat: ${(err as Error).message}` },
      });
      return;
    }

    await this.persist();
    this.send(ws, {
      type: "ready",
      data: {
        sessionId,
        resumed,
        message: "Connected to support. An agent will be with you shortly.",
        history: this.history,
      },
    });
  }

  private async handleVisitorMessage(ws: WebSocket, rawText: unknown) {
    const checked = validateMessageText(rawText);
    if (!checked.ok || !checked.value) {
      this.send(ws, { type: "error", data: { message: checked.error ?? "Invalid message." } });
      return;
    }
    const adapter = adapterFor(this.env);
    if (!this.state?.threadId || !adapter.ownsThread(this.state.threadId)) {
      this.send(ws, { type: "error", data: { message: "Session not initialised." } });
      return;
    }

    // Deliver to the inbox first — only successful sends enter history, so a
    // visitor retry after a failure can't duplicate the message.
    try {
      await adapter.postMessage(this.env, this.state.threadId, {
        name: this.state.user.name,
        text: checked.value,
      });
    } catch (err) {
      this.send(ws, {
        type: "error",
        data: { message: `Could not reach support inbox: ${(err as Error).message}` },
      });
      return;
    }

    const msg: ChatMessage = { from: "visitor", text: checked.value, ts: Date.now() };
    await this.appendHistory(msg);
    this.send(ws, { type: "sent", data: { ts: msg.ts } });
    void this.routerStub()
      .fetch("https://router/touch", {
        method: "POST",
        body: JSON.stringify({ sessionId: this.ctx.id.toString() }),
      })
      .catch((err) => console.error("router touch failed", err));
  }

  // ---- inbound agent replies (webhook / dev console) ---------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/inbound" && request.method === "POST") {
      const body = (await request.json()) as { text: string; agentName?: string };
      const checked = validateMessageText(body.text);
      if (!checked.ok || !checked.value) {
        return Response.json({ error: checked.error }, { status: 400 });
      }
      const msg: ChatMessage = {
        from: "agent",
        text: checked.value,
        ts: Date.now(),
        agentName:
          typeof body.agentName === "string" ? body.agentName.slice(0, 80) : undefined,
      };
      await this.appendHistory(msg);
      // Broadcast: a session can legitimately have several sockets (same chat
      // open in two tabs), so every open socket gets the reply.
      const delivered = this.broadcast({ type: "message", data: msg });
      return Response.json({ ok: true, delivered });
    }

    if (url.pathname === "/history" && request.method === "GET") {
      return Response.json({ user: this.state?.user ?? null, history: this.history });
    }

    return new Response("not found", { status: 404 });
  }
}
