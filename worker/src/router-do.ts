/**
 * RouterDO — a single registry Durable Object holding the lookup tables that
 * connect the identities a chat has:
 *
 *   threadId   -> sessionId   (inbound agent replies)
 *   sessionId  -> summary     (dev console listing)
 */

import { DurableObject } from "cloudflare:workers";
import type { Env, VisitorInfo } from "./types.ts";
import {
  ADMIN_SESSION_LIFETIME_MS,
  ADMIN_SESSION_TOKEN_PREFIX,
  LOGIN_LOCK_LIFETIME_MS,
  LOGIN_LOCK_THRESHOLD,
  PASSWORD_CHANGE_SESSION_LIFETIME_MS,
  addMilliseconds,
  hashAdminPassword,
  parseTimestampMs,
  randomToken,
  sha256Hex,
  timingSafeStringEqual,
  verifyAdminPassword,
} from "./admin-auth.ts";

export interface SessionSummary {
  sessionId: string;
  name: string;
  email: string;
  threadId: string | null;
  lastActive: number;
}

// ---- admin dashboard auth ---------------------------------------------------
//
// Storage layout (key-value, single records + a session prefix):
//
//   admin:credential              the one operator credential + lockout state
//   admin:session:<tokenHash>     a live dashboard session

interface AdminCredential {
  passwordHash: string;
  bootstrapFingerprint: string;
  bootstrapVersionTimestamp: string;
  passwordChangeRequired: boolean;
  failedAttempts: number;
  lockedUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AdminSessionRecord {
  sessionId: string;
  scope: "admin" | "password_change";
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export type AdminLoginResult =
  | { status: "not_configured" }
  | { status: "locked" }
  | { status: "invalid" }
  | { status: "credential_changed" }
  | {
      status: "success";
      sessionToken: string;
      expiresAt: string;
      scope: "admin" | "password_change";
      passwordChangeRequired: boolean;
    };

export interface AdminLoginInput {
  password: string;
  bootstrapPassword: string | null;
  bootstrapFingerprint: string | null;
  bootstrapVersionTimestamp: string | null;
  now: string;
}

export type AdminPasswordChangeResult =
  | { status: "not_configured" }
  | { status: "locked" }
  | { status: "invalid_current" }
  | { status: "credential_changed" }
  | { status: "success"; sessionToken: string; expiresAt: string };

export interface AuthenticatedAdmin {
  sessionId: string;
  scope: "admin" | "password_change";
  passwordChangeRequired: boolean;
}

const ADMIN_CREDENTIAL_KEY = "admin:credential";
const ADMIN_SESSION_PREFIX = "admin:session:";

export class RouterDO extends DurableObject<Env> {
  // ---- used by ChatSessionDO -------------------------------------------

  async lookupByThread(threadId: string): Promise<string | null> {
    return (await this.ctx.storage.get<string>(`thread:${threadId}`)) ?? null;
  }

  async register(
    sessionId: string,
    user: VisitorInfo,
    threadId: string,
  ): Promise<void> {
    const now = Date.now();
    const batch: Record<string, unknown> = {
      [`thread:${threadId}`]: sessionId,
      [`sess:${sessionId}`]: {
        sessionId,
        name: user.name,
        email: user.email,
        threadId,
        lastActive: now,
      } satisfies SessionSummary,
    };
    await this.ctx.storage.put(batch);
  }

  async touch(sessionId: string): Promise<void> {
    const key = `sess:${sessionId}`;
    const existing = await this.ctx.storage.get<SessionSummary>(key);
    if (!existing) return;
    existing.lastActive = Date.now();
    await this.ctx.storage.put(key, existing);
  }

  /**
   * Webhook dedupe: returns true when this update id was already processed.
   * Bounded to the newest ~500 ids; older markers are pruned opportunistically.
   */
  async markUpdateSeen(updateId: number): Promise<boolean> {
    const key = `upd:${String(updateId).padStart(12, "0")}`;
    if (await this.ctx.storage.get(key)) return true;
    await this.ctx.storage.put(key, Date.now());
    const all = await this.ctx.storage.list<number>({ prefix: "upd:" });
    if (all.size > 500) {
      const keys = [...all.keys()].sort();
      await this.ctx.storage.delete(keys.slice(0, all.size - 500));
    }
    return false;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const entries = await this.ctx.storage.list<SessionSummary>({ prefix: "sess:" });
    return [...entries.values()].sort((a, b) => b.lastActive - a.lastActive);
  }

  async getSessionSummary(sessionId: string): Promise<SessionSummary | null> {
    return (await this.ctx.storage.get<SessionSummary>(`sess:${sessionId}`)) ?? null;
  }

  // ---- admin dashboard auth (RPC surface used by the worker) ------------

  private async readAdminCredential(): Promise<AdminCredential | null> {
    return (await this.ctx.storage.get<AdminCredential>(ADMIN_CREDENTIAL_KEY)) ?? null;
  }

  /**
   * Count one password attempt inside a transaction so concurrent failures
   * can't lose increments. The count is taken before verification — every
   * attempt costs, correct or not — and crossing the threshold locks further
   * attempts for LOGIN_LOCK_LIFETIME_MS.
   */
  private admitPasswordAttempt(now: string): Promise<
    | { status: "not_configured" }
    | { status: "locked" }
    | { status: "admitted"; passwordHash: string; passwordChangeRequired: boolean }
  > {
    return this.ctx.storage.transaction(async () => {
      const row = await this.readAdminCredential();
      if (!row) return { status: "not_configured" as const };
      const nowMs = Date.parse(now);
      const lockedUntilMs = row.lockedUntil ? parseTimestampMs(row.lockedUntil) : null;
      if (lockedUntilMs !== null && lockedUntilMs > nowMs) return { status: "locked" as const };

      const priorFailures = row.lockedUntil ? 0 : row.failedAttempts;
      const failures = priorFailures + 1;
      row.failedAttempts = failures;
      row.lockedUntil = failures >= LOGIN_LOCK_THRESHOLD ? addMilliseconds(now, LOGIN_LOCK_LIFETIME_MS) : null;
      await this.ctx.storage.put(ADMIN_CREDENTIAL_KEY, row);
      return {
        status: "admitted" as const,
        passwordHash: row.passwordHash,
        passwordChangeRequired: row.passwordChangeRequired,
      };
    });
  }

  private async insertAdminSession(
    scope: "admin" | "password_change",
    now: string,
    tokenHash: string,
    expiresAt: string,
  ): Promise<void> {
    const record: AdminSessionRecord = {
      sessionId: `as_${randomToken(16)}`,
      scope,
      createdAt: now,
      expiresAt,
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.ctx.storage.put(`${ADMIN_SESSION_PREFIX}${tokenHash}`, record);
  }

  private async revokeAllAdminSessions(now: string): Promise<void> {
    const sessions = await this.ctx.storage.list<AdminSessionRecord>({ prefix: ADMIN_SESSION_PREFIX });
    const batch: Record<string, AdminSessionRecord> = {};
    for (const [key, record] of sessions) {
      if (!record.revokedAt) {
        record.revokedAt = now;
        batch[key] = record;
      }
    }
    if (Object.keys(batch).length > 0) await this.ctx.storage.put(batch);
  }

  async adminLogin(input: AdminLoginInput): Promise<AdminLoginResult> {
    if (input.bootstrapPassword === null || input.bootstrapFingerprint === null) {
      return { status: "not_configured" };
    }
    const bootstrapPassword = input.bootstrapPassword;
    const bootstrapFingerprint = input.bootstrapFingerprint;
    // A missing version timestamp only disables rotation candidacy (the version
    // comparison below); it must not block ordinary logins. The empty string
    // parses as an invalid timestamp, which always loses — fail-safe.
    const bootstrapVersionTimestamp = input.bootstrapVersionTimestamp ?? "";

    const initialCredential = await this.readAdminCredential();
    if (!initialCredential || initialCredential.bootstrapFingerprint !== bootstrapFingerprint) {
      const proofQualified = timingSafeStringEqual(input.password, bootstrapPassword);
      // The 100k-iteration hash is consumed only when provisioning the first
      // credential or when the proof of possession passed. Skipping it otherwise
      // closes unauthenticated CPU amplification during the rotation-pending window.
      const needsHash = !initialCredential || proofQualified;
      const bootstrapPasswordHash = needsHash ? await hashAdminPassword(bootstrapPassword) : "";
      await this.ctx.storage.transaction(async () => {
        const current = await this.readAdminCredential();
        if (!current) {
          if (!needsHash) return;
          await this.ctx.storage.put(ADMIN_CREDENTIAL_KEY, {
            passwordHash: bootstrapPasswordHash,
            bootstrapFingerprint,
            bootstrapVersionTimestamp,
            passwordChangeRequired: true,
            failedAttempts: 0,
            lockedUntil: null,
            createdAt: input.now,
            updatedAt: input.now,
          } satisfies AdminCredential);
          return;
        }
        if (current.bootstrapFingerprint === bootstrapFingerprint) return;
        const currentVersionMs = parseTimestampMs(current.bootstrapVersionTimestamp);
        const candidateVersionMs = parseTimestampMs(bootstrapVersionTimestamp);
        // A null stored timestamp means the credential predates version metadata:
        // any valid candidate is definitionally newer. A null candidate still
        // loses — rollback protection depends on provable ordering.
        if (
          !proofQualified
          || candidateVersionMs === null
          || (currentVersionMs !== null && currentVersionMs >= candidateVersionMs)
        ) {
          return;
        }
        await this.ctx.storage.put(ADMIN_CREDENTIAL_KEY, {
          ...current,
          passwordHash: bootstrapPasswordHash,
          bootstrapFingerprint,
          bootstrapVersionTimestamp,
          passwordChangeRequired: true,
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: input.now,
        });
        await this.revokeAllAdminSessions(input.now);
      });
    }

    const credential = await this.readAdminCredential();
    if (!credential) return { status: "not_configured" };

    const admission = await this.admitPasswordAttempt(input.now);
    if (admission.status !== "admitted") return admission.status === "locked" ? { status: "locked" } : { status: "not_configured" };

    const passwordValid = await verifyAdminPassword(input.password, admission.passwordHash);
    if (!passwordValid) return { status: "invalid" };

    const sessionToken = `${ADMIN_SESSION_TOKEN_PREFIX}${randomToken(32)}`;
    const tokenHash = await sha256Hex(sessionToken);

    return this.ctx.storage.transaction(async (): Promise<AdminLoginResult> => {
      const current = await this.readAdminCredential();
      if (!current || current.passwordHash !== admission.passwordHash) return { status: "credential_changed" };
      const passwordChangeRequired = current.passwordChangeRequired;
      const scope = passwordChangeRequired ? ("password_change" as const) : ("admin" as const);
      const expiresAt = addMilliseconds(
        input.now,
        passwordChangeRequired ? PASSWORD_CHANGE_SESSION_LIFETIME_MS : ADMIN_SESSION_LIFETIME_MS,
      );
      current.failedAttempts = 0;
      current.lockedUntil = null;
      await this.ctx.storage.put(ADMIN_CREDENTIAL_KEY, current);
      await this.insertAdminSession(scope, input.now, tokenHash, expiresAt);
      return { status: "success", sessionToken, expiresAt, scope, passwordChangeRequired };
    });
  }

  async adminChangePassword(input: {
    currentPassword: string;
    nextPassword: string;
    now: string;
  }): Promise<AdminPasswordChangeResult> {
    const admission = await this.admitPasswordAttempt(input.now);
    if (admission.status !== "admitted") return admission.status === "locked" ? { status: "locked" } : { status: "not_configured" };

    const passwordValid = await verifyAdminPassword(input.currentPassword, admission.passwordHash);
    if (!passwordValid) return { status: "invalid_current" };

    const nextPasswordHash = await hashAdminPassword(input.nextPassword);
    const sessionToken = `${ADMIN_SESSION_TOKEN_PREFIX}${randomToken(32)}`;
    const tokenHash = await sha256Hex(sessionToken);

    return this.ctx.storage.transaction(async (): Promise<AdminPasswordChangeResult> => {
      const current = await this.readAdminCredential();
      if (!current || current.passwordHash !== admission.passwordHash) return { status: "credential_changed" };
      const expiresAt = addMilliseconds(input.now, ADMIN_SESSION_LIFETIME_MS);
      await this.ctx.storage.put(ADMIN_CREDENTIAL_KEY, {
        ...current,
        passwordHash: nextPasswordHash,
        passwordChangeRequired: false,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: input.now,
      });
      await this.revokeAllAdminSessions(input.now);
      await this.insertAdminSession("admin", input.now, tokenHash, expiresAt);
      return { status: "success", sessionToken, expiresAt };
    });
  }

  /**
   * Resolve a bearer token to a live session. Tokens are random 32-char
   * lowercase alnum with the ocs_ prefix; anything else is rejected before a
   * storage read. Expired and revoked sessions are treated as absent.
   */
  async adminAuthenticate(token: string, now: string): Promise<AuthenticatedAdmin | null> {
    if (!/^ocs_[a-z0-9]{32}$/.test(token)) return null;
    const tokenHash = await sha256Hex(token);
    const record = await this.ctx.storage.get<AdminSessionRecord>(`${ADMIN_SESSION_PREFIX}${tokenHash}`);
    if (!record || record.revokedAt) return null;
    if (Date.parse(record.expiresAt) <= Date.parse(now)) return null;
    const credential = await this.readAdminCredential();
    if (!credential) return null;
    record.lastUsedAt = now;
    await this.ctx.storage.put(`${ADMIN_SESSION_PREFIX}${tokenHash}`, record);
    return {
      sessionId: record.sessionId,
      scope: record.scope,
      passwordChangeRequired: credential.passwordChangeRequired,
    };
  }

  async adminLogout(token: string, now: string): Promise<void> {
    const tokenHash = await sha256Hex(token);
    const record = await this.ctx.storage.get<AdminSessionRecord>(`${ADMIN_SESSION_PREFIX}${tokenHash}`);
    if (!record || record.revokedAt) return;
    record.revokedAt = now;
    await this.ctx.storage.put(`${ADMIN_SESSION_PREFIX}${tokenHash}`, record);
  }

  // ---- HTTP surface (worker calls these over fetch) ---------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname.startsWith("/by-thread/")) {
      const threadId = decodeURIComponent(url.pathname.slice("/by-thread/".length));
      return Response.json({ sessionId: await this.lookupByThread(threadId) });
    }
    if (request.method === "POST" && url.pathname === "/register") {
      const body = (await request.json()) as {
        sessionId: string;
        user: VisitorInfo;
        threadId: string;
      };
      await this.register(body.sessionId, body.user, body.threadId);
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/touch") {
      const { sessionId } = (await request.json()) as { sessionId: string };
      await this.touch(sessionId);
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/mark-update-seen") {
      const { updateId } = (await request.json()) as { updateId: number };
      return Response.json({ seen: await this.markUpdateSeen(updateId) });
    }
    if (request.method === "GET" && url.pathname === "/sessions") {
      return Response.json(await this.listSessions());
    }
    return new Response("not found", { status: 404 });
  }
}
