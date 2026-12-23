/**
 * Inbox adapter seam — the piece of this system that "is Discord" in the blog's
 * design and "is Telegram" in ours. A team inbox only needs to know how to:
 *
 *  - ensureThread:    create a conversation container for a chat session
 *                     (Telegram forum topic, Discord thread, dev thread id)
 *  - postMessage:     deliver a visitor message into that container
 *
 * Inbound agent replies travel back over whatever channel the inbox offers
 * (Telegram webhook, Discord relay, or the dev console's HTTP endpoint) and are
 * routed to a ChatSessionDO via the RouterDO's thread -> session mapping.
 */

import type { Env, VisitorInfo } from "../types.ts";

export interface InboxAdapter {
  /** true if threadId was created by this adapter. */
  ownsThread(threadId: string): boolean;

  /**
   * Create a thread/topic for this chat session and return its id. Never return
   * another session's thread: the visitor's email is unverified.
   */
  ensureThread(env: Env, sessionId: string, user: VisitorInfo): Promise<string>;

  /** Deliver a message into the thread — visitor-authored on the way in, and
   *  agent-authored when a dashboard reply is mirrored so the external record
   *  stays complete. The `name` field carries the author either way. */
  postMessage(
    env: Env,
    threadId: string,
    message: { name: string; text: string },
  ): Promise<void>;

  /** Optional greeting posted once when a brand-new thread is created. */
  greet?(
    env: Env,
    threadId: string,
    user: VisitorInfo,
  ): Promise<void>;
}

/** 1 hour — a session id stays resumable this long after last activity. */
export const RESUME_WINDOW_MS = 60 * 60 * 1000;
