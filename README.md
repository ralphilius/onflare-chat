# Onflare Chat

Live chat for your website, answered from Telegram. Part of the
[Onflare](https://onflare.dev) umbrella of infrastructure primitives you deploy
into your own Cloudflare account — source-available under the
[Onflare Source License](LICENSE). Repo codename: `chatflare`.

A lightweight support chat widget — the "drop Intercom, keep the conversation"
idea from
[tasrieit.com's Discord+Workers post](https://tasrieit.com/blog/building-custom-chat-widget-discord-cloudflare-workers),
except the team inbox is a **Telegram supergroup** instead of Discord.

```
visitor's site                       Cloudflare                        Telegram
┌──────────────┐   WebSocket   ┌──────────────────┐   Bot API    ┌──────────────┐
│ <chat-widget>│ ◄──────────► │ Worker +         │ ───────────► │ supergroup   │
│  (~5KB, WC)  │              │ Durable Objects  │ ◄── webhook─ │ forum topics │
└──────────────┘              └──────────────────┘              └──────────────┘
```

- **Widget** (`widget/`): zero-dependency Web Component, esbuild → one file.
- **Worker** (`worker/`): TypeScript, two Durable Objects —
  `ChatSessionDO` (one per conversation: WebSocket + history + thread id,
  hibernation-friendly) and `RouterDO` (thread→session
  routing for inbound replies).
- **Demo** (`demo/`): static page hosting the widget + a dev agent console.
- **Inbox adapters** (`worker/src/adapters/`): seam behind `ensureThread` /
  `postMessage` / `greet`. Ships `dev` (no credentials needed) and `telegram`.

## Features

- Name + email capture, real-time two-way chat over one WebSocket
- One forum topic per chat session
- Page-refresh resume: session restored from `localStorage` within **1 hour**
- Auto-reconnect with exponential backoff (2s → 4s → 8s → 16s → 30s cap)
- Optional Cloudflare Turnstile on the start form (env-flagged)
- Input sanitising, length caps, origin allow-list
- Operator dashboard (`/dashboard/`) — password login, live session list,
  full histories, and replies that reach the visitor and mirror into Telegram
- Dev adapter + agent console (`/agent.html`) for zero-credential local runs

## Develop

```sh
npm install
npm run build        # esbuild: widget/src -> demo/chat-widget.js
npm run dev          # wrangler dev on http://localhost:8787
npm test             # unit tests (node:test)
npm run e2e          # WebSocket smoke test against the dev server
```

Open http://localhost:8787/demo, start a chat, then open
http://localhost:8787/agent.html in a second tab and reply as the agent.

## Configuration

Vars live in `wrangler.toml` `[vars]` or the Cloudflare dashboard (Settings →
Variables and Secrets). `keep_vars = true` keeps dashboard values only for keys
**not** listed in `[vars]` — a key in the file overwrites the dashboard on every
deploy. `INBOX_ADAPTER` and `TELEGRAM_CHAT_ID` are therefore dashboard-only;
`INBOX_ADAPTER` defaults to `"dev"` when unset (local `wrangler dev` included).

| var | purpose |
| --- | --- |
| `INBOX_ADAPTER` | `"dev"` or `"telegram"` |
| `ALLOWED_ORIGINS` | comma list; `*` while developing, lock down in prod |
| `TURNSTILE_SITE_KEY` | set to enable the Turnstile check |
| `TELEGRAM_CHAT_ID` | supergroup id, e.g. `-100xxxxxxxxxx` |

Secrets (`wrangler secret put` or `.dev.vars` locally):

`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TURNSTILE_SECRET_KEY`,
`ADMIN_INITIAL_PASSWORD` (dashboard bootstrap — without it login does not
exist), `DEV_CONSOLE_TOKEN` (`/api/dev/*` requires this token on any
non-localhost host and stays open only under `wrangler dev` on localhost).

Deploy with `npm run deploy` (runs the widget build itself via `[build].command`)
or connect the repo to Workers Builds — a bare `npx wrangler deploy` works
because `wrangler.toml` lives at the repo root.

## Operator dashboard

`/dashboard/` is the operator surface: sign in, see every conversation as it
happens, read full histories, and reply. Replies reach the visitor instantly
and are mirrored into the Telegram topic, so the external record stays
complete whichever surface the team answers from.

- First sign-in uses the `ADMIN_INITIAL_PASSWORD` secret and forces an
  immediate password change (10+ characters). After the change, the bootstrap
  password is dead for logins — it remains only as the recovery path: rotate
  the secret and redeploy, and the first login with the new bootstrap password
  resets the credential (provably-newer deploys only, so a rollback can't
  resurrect it).
- Passwords are PBKDF2-hashed, sessions are 12-hour bearer tokens stored only
  as hashes, and five failed attempts lock sign-in for 15 minutes.
- The dashboard is bearer-token API + static assets, no cookies — there is no
  CSRF surface and no CORS exposure.

## Go live on Telegram

1. `@BotFather` → `/newbot` → copy the token.
2. Create a **supergroup**, enable **Topics** (group settings), add the bot as
   admin. Get the group id (forward a message to `@getmyid_bot`/`@RawDataBot`,
   or read it from `getUpdates` after posting — it's the `-100…` `chat.id`).
3. `wrangler secret put TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`
   (any random string), and optionally `TURNSTILE_SECRET_KEY` — or add them as
   runtime secrets in the dashboard (Settings → Variables and Secrets, not
   Settings → Build, whose values never reach the Worker).
4. In the dashboard, set `INBOX_ADAPTER="telegram"` and `TELEGRAM_CHAT_ID`;
   set `ALLOWED_ORIGINS` in `wrangler.toml`, then `npm run deploy`.
5. Point Telegram at the worker:
   `TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… WORKER_URL=https://chatflare.….workers.dev npm run setup:telegram`

Embed on any site:

```html
<chat-widget endpoint="https://chatflare.<acct>.workers.dev"></chat-widget>
<script src="https://chatflare.<acct>.workers.dev/chat-widget.js" defer></script>
```

## Wire protocol

```jsonc
// client -> worker (after WS open)
{ "type": "init",    "data": { "name": "Ada", "email": "a@b.co", "page": "/", "turnstileToken": "…" } }
{ "type": "message", "data": { "text": "hello" } }

// worker -> client
{ "type": "ready",   "data": { "sessionId": "…", "resumed": false, "message": "Connected…", "history": [] } }
{ "type": "message", "data": { "from": "agent", "text": "hi", "ts": 0, "agentName": "Ralph" } }
{ "type": "sent",    "data": { "ts": 0 } }
{ "type": "error",   "data": { "message": "…" } }
```

Reconnects pass `?session=<sessionId>` on `/api/ws`; inbound agent replies hit
`POST /webhook/telegram` (verified via `X-Telegram-Bot-Api-Secret-Token`).

## License

[Onflare Source License 1.0](LICENSE). Production use of this version is free
under the Production Use Grant while the product is in beta; read the license
for the exact terms. Product page: [onflare.dev/chat](https://onflare.dev/chat).
