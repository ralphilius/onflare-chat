/** Input validation + normalisation. Pure functions, unit-tested. */

export const LIMITS = {
  name: 80,
  email: 254,
  text: 2000,
  page: 500,
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARS = /[\x00-\x1F\x7F]/g;

export interface Validated<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

function clamp(input: unknown, max: number): string {
  return String(input ?? "")
    .replace(CONTROL_CHARS, "")
    .trim()
    .slice(0, max);
}

export function validateVisitor(input: unknown): Validated<{
  name: string;
  email: string;
  page?: string;
}> {
  const data = (input ?? {}) as Record<string, unknown>;
  const name = clamp(data.name, LIMITS.name);
  const email = clamp(data.email, LIMITS.email).toLowerCase();
  const page = clamp(data.page, LIMITS.page) || undefined;

  if (!name) return { ok: false, error: "Name is required." };
  if (!EMAIL_RE.test(email)) return { ok: false, error: "A valid email is required." };
  return { ok: true, value: { name, email, page } };
}

export function validateMessageText(input: unknown): Validated<string> {
  const text = clamp(input, LIMITS.text);
  if (!text) return { ok: false, error: "Message cannot be empty." };
  return { ok: true, value: text };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
