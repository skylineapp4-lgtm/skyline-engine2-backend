# Skyline AI — Backend

Node.js backend for Skyline AI: a Hono API (`server/app.ts`) served with `@hono/node-server`,
a MongoDB data layer (`mongoose`), a durable in-database job queue, and a standalone background
worker. This is the **backend-only** half of the split system; the UI lives in `skyline-frontend`
(deployed separately on Vercel).

## What's inside

| Path | Role |
| --- | --- |
| `server/index.ts` | API entry point — listens on `$PORT` (default 8080) |
| `server/app.ts` | Hono app mounted at `/api/v1` (CORS, health probe, public auth + webhook routes, authenticated routes with CSRF) |
| `server/routes/` | HTTP routes: auth, people/agents, commerce, webhooks, system |
| `server/services/` | Business logic (auth, workspace, research, sales, payments, orders, email, backups, jobs…) |
| `server/jobs/` | Worker job handlers + periodic schedules |
| `server/worker.ts` | Worker entry point — claims jobs with leases, retries, dead-letter |
| `server/models/`, `server/db/` | Mongo models and connection helpers |
| `server/integrations/` | AI gateway, SearXNG, research/report engines, mailbox, Paystack, backup storage |
| `server/core/`, `server/config/` | Errors, crypto, permissions, state machines, env config |
| `scripts/init-db.ts` | Creates indexes + default workspace data (`pnpm db:init`) |
| `tests/` | Vitest unit + integration suites |
| `render.yaml` | Render Blueprint: API web service + worker service |

## Requirements

- Node.js 20+ (Node 22 recommended)
- A MongoDB Atlas database (`MONGODB_URI`)

## Environment variables

Start from `.env.example` — it documents every variable the backend reads.

**Core (required before real use):**

| Variable | Notes |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `JWT_ACCESS_SECRET` | `openssl rand -base64 32` |
| `JWT_REFRESH_SECRET` | `openssl rand -base64 32` |
| `TOTP_ENCRYPTION_KEY` | `openssl rand -base64 32` |
| `CEO_SETUP_TOKEN` | Your passphrase to create the first CEO at `/setup` |
| `SKYLINE_MODE` | `test` (Paystack test keys, allowlisted email) or `live` |
| `APP_BASE_URL` | Public URL of the **frontend** (Vercel), e.g. `https://skyline.vercel.app` |
| `FRONTEND_URL` | Same as `APP_BASE_URL` (CORS allowlist + links in emails) |
| `BACKEND_URL` | Public URL of **this API on Render**, e.g. `https://skyline-api.onrender.com` |
| `BACKUP_ENCRYPTION_KEY` | `openssl rand -base64 32` |
| `BACKUP_STORAGE_PROVIDER` | `local`, `s3` or `vercel-blob` |

**Feature groups (as needed):** `CORS_ORIGINS`, AI gateway (`AI_API_BASE_URL`, `AI_API_KEY`,
`AI_MODEL_*`), search/engines (`SEARXNG_BASE_URL`, `ENGINE_3_*`, `ENGINE_4_*`), mailbox (`EMAIL_*`),
Paystack (`PAYSTACK_SECRET_KEY`, `PAYSTACK_BASE_URL`, `PAYSTACK_WEBHOOK_SECRET`), backups
(`BACKUP_STORAGE_*`, `BLOB_READ_WRITE_TOKEN`), operational defaults (`EMPLOYEE_SESSION_TTL_MINUTES`,
`SUPPORT_CASE_*`, `BACKUP_SCHEDULE`, `LOG_LEVEL`).

Set the **same** variables on both Render services (API and worker). `PORT` is injected by Render.

## Local development

```bash
pnpm install
cp .env.example .env.development.local   # fill MONGODB_URI + secrets
pnpm db:init                              # indexes + default workspace data
pnpm server                              # API on http://localhost:8080
pnpm worker                              # worker (separate terminal)
```

Point the frontend's `BACKEND_URL` at `http://localhost:8080`.

## Deploying to Render

### Option A — Blueprint (`render.yaml`)

1. Push this repository to GitHub.
2. Render → **New → Blueprint**, pick this repo. Render creates `skyline-api` (web) and
   `skyline-worker` (worker) from `render.yaml`.
3. Fill the `sync: false` variables in the dashboard for **both** services (or set them as a shared
   Render Environment Group), plus any optional feature variables from `.env.example`.
4. After the API is live, copy its URL (`https://skyline-api.onrender.com`) into:
   - this API's `BACKEND_URL`
   - the frontend's `BACKEND_URL` (Vercel)
5. Run the database bootstrap once against Atlas: `pnpm db:init` locally with production
   `MONGODB_URI`, or from the Render service shell.

### Option B — manual services

- **Web Service** (`skyline-api`): Build `pnpm install --frozen-lockfile`, Start `pnpm start`,
  Health check path `/api/v1/health`.
- **Background Worker** (`skyline-worker`): Build `pnpm install --frozen-lockfile`, Start `pnpm worker`.

### Webhooks and CORS

- **Paystack webhook:** `https://<BACKEND_URL>/api/v1/webhooks/paystack` (direct to Render, not via
  the frontend proxy).
- The browser reaches the API through the frontend's Next.js rewrite proxy, so cookies are
  first-party and CORS is not required for normal use. `CORS_ORIGINS` still exists for direct
  cross-origin calls; when an origin is allowed, cookies use `SameSite=None; Secure`.
- IMAP/SMTP must be reachable from Render's egress for mailbox features.

### Notes

- `server/config/load-env.ts` only fills variables that are not already set, so Render's environment
  always wins; files are optional in production.
- The worker writes a periodic heartbeat; if it isn't running, the frontend's Settings → System page
  reports that background jobs are paused.

## Checks

```bash
pnpm typecheck
pnpm test
```
