/**
 * Dev adapter — no third-party account needed. "Threads" are just ids derived
 * from the session id, one per chat session.
 * Agent replies are injected through the /api/dev/thread/:sessionId/reply
 * endpoint (the demo's agent.html console uses it).
 */

import type { Env, VisitorInfo } from "../types.ts";
import type { InboxAdapter } from "./types.ts";

export const devAdapter: InboxAdapter = {
  ownsThread: (id) => id.startsWith("dev-"),

  async ensureThread(env: Env, sessionId: string, user: VisitorInfo) {
    return `dev-${sessionId}`;
  },

  async postMessage(_env: Env, _threadId: string, _message: { name: string; text: string }) {
    // Messages already live in the session DO's history; nothing else to do.
  },
};
