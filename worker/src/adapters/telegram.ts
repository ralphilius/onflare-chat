/**
 * Telegram adapter — the "Discord" of this build.
 *
 * Team inbox = a Telegram supergroup with Topics enabled. Each chat session is
 * a forum topic created via createForumTopic; visitor messages go in with
 * sendMessage(message_thread_id=...); agent replies arrive back through a
 * bot webhook and are routed by message_thread_id -> sessionId.
 */

import type { Env, VisitorInfo } from "../types.ts";
import type { InboxAdapter } from "./types.ts";

const API = "https://api.telegram.org";

async function tgCall<T>(
  env: Env,
  method: string,
  payload: Record<string, unknown>,
): Promise<T> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is not set");
  const res = await fetch(`${API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!body.ok) {
    throw new Error(`Telegram ${method} failed: ${body.description ?? res.status}`);
  }
  return body.result;
}

export const telegramAdapter: InboxAdapter = {
  ownsThread: (id) => /^\d+$/.test(id),

  async ensureThread(env: Env, sessionId: string, user: VisitorInfo) {
    const title = `Support: ${user.name}`.slice(0, 128);
    const topic = await tgCall<{ message_thread_id: number }>(
      env,
      "createForumTopic",
      { chat_id: env.TELEGRAM_CHAT_ID, name: title },
    );
    return String(topic.message_thread_id);
  },

  async greet(env: Env, threadId: string, user: VisitorInfo) {
    const page = user.page ? `\nPage: ${user.page}` : "";
    await tgCall(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      message_thread_id: Number(threadId),
      text: `New chat\nName: ${user.name}\nEmail: ${user.email}${page}`,
    });
  },

  async postMessage(env: Env, threadId: string, message: { name: string; text: string }) {
    await tgCall(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      message_thread_id: Number(threadId),
      text: `${message.name}: ${message.text}`.slice(0, 4096),
    });
  },
};

/** Shape of the Telegram update fields we read. */
export interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id: number;
    message_thread_id?: number;
    text?: string;
    from?: { is_bot: boolean; first_name?: string; username?: string };
    chat?: { id: number; type: string };
  };
}

/**
 * Verify + parse an inbound webhook update.
 * Returns the routing info on success, null when the update is ignorable
 * (bot's own messages, non-topic messages, other chats), throws on bad secret.
 */
export function parseTelegramUpdate(
  request: Request,
  env: Env,
  update: TelegramUpdate,
): { threadId: string; text: string; agentName: string } | null {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
    throw new Error("bad webhook secret");
  }
  const msg = update.message;
  if (!msg?.text || msg.message_thread_id == null) return null;
  if (msg.from?.is_bot) return null;
  if (env.TELEGRAM_CHAT_ID && String(msg.chat?.id) !== env.TELEGRAM_CHAT_ID) return null;

  return {
    threadId: String(msg.message_thread_id),
    text: msg.text.slice(0, 4096),
    agentName: msg.from?.first_name ?? msg.from?.username ?? "agent",
  };
}
