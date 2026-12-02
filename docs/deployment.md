# Deployment layout (static web published; backend not deployed)

Status: **Partially Implemented** — the static web app has been published to Vercel. Cross-origin settings are prepared locally, the API build is hardened for production and containerised, but no Node API host or managed database has been provisioned, and no full application cutover has occurred.

Production guards now enforced by `apps/api/src/common/config.ts`, `apps/api/src/common/store.ts` and `apps/api/src/common/postgres-store.ts`:

- `NODE_ENV=production` requires `DATA_ADAPTER=postgres` and `DATABASE_URL`; the local JSON adapter is rejected instead of being used as a silent fallback.
- `SESSION_SECRET` must be at least 32 characters; the deterministic development secret is never used in production.
- `APP_URL`, `COOKIE_SECURE=true`, `COOKIE_SAMESITE=none` and `CREDENTIAL_MASTER_KEY` are required. Without the cookie flags the browser drops the session cookie across the Vercel/API origins and login appears to fail.
- PostgreSQL TLS is verified by default. `PGSSLMODE=disable` is rejected in production and `rejectUnauthorized: false` no longer exists in the codebase. An explicit CA bundle can be supplied with `PGSSLROOTCERT` (file path).
- Startup fails before the port is bound when any of the above is missing, and `SIGTERM`/`SIGINT` close the HTTP server and database pool.

## Target architecture

| Layer | Host | Runtime note |
| --- | --- | --- |
| Web (`apps/web`) | Vercel static site | `vercel.json` builds `npm run build:web` and serves `dist/web` with an SPA rewrite. |
| API + WebSocket (`apps/api`) | Single Node host (e.g. Railway/Render/Fly.io) | Long-lived `ws` server, in-memory presence (`WorldRegistry`) and in-memory rate limiters require **one** instance (ADR-002). |
| State | Managed PostgreSQL | `DATA_ADAPTER=postgres` uses one `saha_state` JSONB row with `SELECT ... FOR UPDATE`. Runtime-unverified; must be exercised on a disposable staging database first. |

Vercel Serverless alone cannot run the current API: it has no persistent filesystem, no long-lived WebSocket, and would split the in-memory presence/rate-limit state across invocations.

## Required environment variables

On Vercel (build-time for Vite):

- `VITE_API_URL` — API origin, e.g. `https://saha-api.up.railway.app` (no trailing slash). Empty keeps same-origin relative paths for local dev.
- `VITE_WS_URL` — WS origin, e.g. `wss://saha-api.up.railway.app`. Empty derives it from `location.host`.

On the Node host:

- `PORT` — default `4000`.
- `APP_URL` — comma-separated browser origins; must include the exact Vercel domain. Drives CORS `Access-Control-Allow-Origin` with credentials.
- `COOKIE_SAMESITE=none` and `COOKIE_SECURE=true` — required because the Vercel domain and API domain are different sites. Browsers reject `SameSite=None` without `Secure`. Local development keeps the defaults `lax` / `false`.
- `NODE_ENV=production` — enables all fail-closed startup checks. Do not run a public host with `NODE_ENV` unset.
- `DATA_ADAPTER=postgres` and `DATABASE_URL` — managed Postgres connection string. `PG_POOL_MAX` is optional.
- `SESSION_SECRET` — **required in production**, at least 32 characters. Used to HMAC one-time reset codes; there is no production fallback.
- `PGSSLMODE` — optional; defaults to verified TLS. `disable` is rejected in production. Use `verify-full` (or `require`/`verify-ca`, which are still verified by this adapter) against managed Postgres.
- `PGSSLROOTCERT` — optional absolute path to a CA bundle when the provider does not chain to a public root.
- `CREDENTIAL_MASTER_KEY` — **required in production**. A 64-character hex key or a long passphrase used to derive an AES-256-GCM key for the credential vault. Without it, any vault operation fails closed; development uses a loudly warned deterministic fallback only.
- `CREDENTIAL_KEY_VERSION` — integer version stamped on every sealed record (default `1`).
- `CREDENTIAL_MASTER_KEY_PREVIOUS` — set only while re-sealing records after a key change with `POST /api/admin/credentials/rotate-key`; unset it afterwards.

The three credential cookies remain split: `saha_session` (HttpOnly), `saha_csrf` (readable by the client for double-submit), and the short-lived WebSocket ticket. Only their transport attributes change; no secret is exposed to JavaScript.

## Steps before publishing

1. Run `npm.cmd run lint`, `npm.cmd test`, `npm.cmd run build` after any environment change.
2. Provision a **disposable staging** Postgres database. Apply `apps/api/migrations/0000_initial_schema.sql` (additive only) with an approved tool, then run the API with `DATA_ADAPTER=postgres` and verify health, auth, tenant isolation and concurrency against it. No migration or restore drill has been executed yet.
3. Provision the single Node instance, set the API variables above, and confirm `/api/health` reports `dataAdapter: postgres` and `databaseUrlConfigured: true`. A wrong password, missing TLS or blocked network fails startup rather than degrading to JSON.
4. Log in with `npx vercel login`, then create a new project and set the two `VITE_*` variables before the first build.
5. Deploy the web app with `npx vercel --prod` from the repository root once the API URL is reachable over HTTPS/WSS.
6. Verify login end to end from the Vercel origin: `POST /api/auth/login` must return JSON (not `405`) and the session cookie must be accepted on `GET /api/auth/me`.

## Container deployment (API + WebSocket)

`Dockerfile` builds only the API and runs it as a single non-root Node process; the static web bundle stays on Vercel. It uses `NODE_ENV=production`, exposes `PORT` (default `4000`) and includes a healthcheck against `/api/health`.

```bash
docker build -t saha-api .
docker run --rm -p 4000:4000 \
  -e NODE_ENV=production \
  -e PORT=4000 \
  -e APP_URL=https://virtual-office-saas-brown.vercel.app \
  -e COOKIE_SAMESITE=none -e COOKIE_SECURE=true \
  -e DATA_ADAPTER=postgres \
  -e DATABASE_URL='postgresql://...' \
  -e SESSION_SECRET='<32+ random characters>' \
  -e CREDENTIAL_MASTER_KEY='<64 hex characters>' \
  saha-api
```

Never commit these values or pass them through chat. On hosts that inject a `PORT` and terminate TLS at the edge (Railway, Render, Fly.io, a Docker VM), set the same variables in the host dashboard. The service must remain a **single instance** because presence and rate limiting are in-memory (ADR-002). If the provider requires a public health path, use `GET /api/health`.

The `dist/web` folder is not copied into the image. Vercel serves the UI and points at the API through `VITE_API_URL` and `VITE_WS_URL`.

## Railway (Node host) preparation

`railway.json` pins Railway to `Dockerfile` and configures `/api/health` as the healthcheck with restart-on-failure. The database is **not** created on Railway: the owner's disposable Supabase project is the datastore.

Before deployment the owner performs these two steps locally, outside chat:

1. Store the Supabase connection string in the local environment, never in a file that is committed:

   ```powershell
   $uri = Read-Host -AsSecureString 'DATABASE_URL'
   [Environment]::SetEnvironmentVariable('DATABASE_URL', [System.Net.NetworkCredential]::new('', $uri).Password, 'User')
   ```

   Prefer the **session pooler** URI (port `5432`) with `?sslmode=verify-full`. The adapter verifies TLS certificates; `PGSSLMODE=disable` is rejected in production. Supabase's managed Postgres chains to a private root, so the public `certs/supabase-root-ca.crt` bundle is copied into the image and wired through `PGSSLROOTCERT` (see below).

2. Authenticate the host:

   ```powershell
   railway login
   ```

The deploy command then injects production values from the local environment into Railway without echoing them:

```powershell
railway variables set `
  NODE_ENV=production `
  PORT=4000 `
  APP_URL=https://virtual-office-saas-brown.vercel.app `
  COOKIE_SAMESITE=none `
  COOKIE_SECURE=true `
  DATA_ADAPTER=postgres `
  PGSSLMODE=verify-full `
  PGSSLROOTCERT=/app/certs/supabase-root-ca.crt `
  SESSION_SECRET=$env:SESSION_SECRET `
  CREDENTIAL_MASTER_KEY=$env:CREDENTIAL_MASTER_KEY `
  DATABASE_URL=$env:DATABASE_URL
railway up
```

`SESSION_SECRET` and `CREDENTIAL_MASTER_KEY` are generated locally and kept only in the host environment; they are never printed, committed, or sent in chat. After `railway up`, use `railway domain` for the public API origin and set `VITE_API_URL` / `VITE_WS_URL` on Vercel before redeploying the UI.

## Not covered by this preparation

- LiveKit, Google OAuth/Drive, SMS, payment provider credentials and real media capture remain external blockers.
- The owner supplied the GitHub destination `https://github.com/zeyadsaeed2025-wq/saha.git` and Supabase project `wyjnopgbdszzkehxside`. The Supabase dashboard URL is not a connection string: `DATABASE_URL` with the database password and network access to the project's Postgres port are still required. No Vercel project, Render/Node host, database round-trip or deployment was executed.
- In-memory rate limiting and presence are correct only while the API runs as a single instance.
- This document does **not** authorize provisioning or activating paid services; those require explicit owner approval.

## GitHub Pages (static UI only)

`.github/workflows/deploy-pages.yml` builds `apps/web` with `--base=/<repo-name>/` and publishes `dist/web` to GitHub Pages on every push to `supabase-safe-connection`. It also copies `index.html` to `404.html` so React Router deep links resolve.

GitHub Pages serves static files only. It **cannot** run the Express API, the WebSocket world server, the local JSON store, or PostgreSQL. With no `VITE_API_URL` / `VITE_WS_URL`, the published UI calls `/api/...` and `/ws/...` on the Pages origin and those requests fail. Login, organizations, attendance, reports and the 2D office remain unavailable until a separate Node host is deployed and those two build-time variables point to it.

To activate: in repository **Settings → Pages**, set **Source** to **GitHub Actions**. The workflow needs no secrets. Publishing the static UI is not a production cutover and does not authorize database migration or adapter activation.

## Vercel deployment executed (static UI only)

On 2026-11-24 the static web app was deployed from `vercel.json` to the Vercel team scope supplied by the owner:

- Production URL: `https://virtual-office-saas-brown.vercel.app`
- Preview URL: `https://virtual-office-saas-mefn1uhmq-zeyadsaeed600-3050s-projects.vercel.app`
- Build: `npm run build:web` → `dist/web`, with the existing SPA rewrite to `index.html`.

Verification: `/` and `/app/admin` return `200 text/html`. `/api/health` also returns `200 text/html` because the SPA rewrite serves `index.html` for every path; it is **not** a JSON API response. No Express API, WebSocket server, local JSON store, PostgreSQL adapter, `DATABASE_URL`, or credential vault is running on Vercel. Login, data, attendance and the 2D office therefore do not work on this deployment. `VITE_API_URL` and `VITE_WS_URL` were intentionally left unset because no API host exists yet.

No secrets were printed or committed. This deployment does not authorize database migration, adapter activation, or production cutover.
