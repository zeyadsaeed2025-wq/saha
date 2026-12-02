# Deployment layout (web + API on Vercel; PostgreSQL on Supabase)

Status: **Implemented for HTTP** — the static web app **and** the Express API are deployed to the
same Vercel project, backed by the disposable Supabase PostgreSQL database. Browser login, session
persistence, organizations and the authenticated dashboard work on the public domain.
**Not implemented:** the realtime 2D office (WebSocket) and scheduled attendance transitions,
because Vercel Hobby Functions cannot hold long-lived WebSocket connections.

## Live deployment

- Production URL: `https://virtual-office-saas-brown.vercel.app`
- Hosting: Vercel (Hobby), one project serving both the SPA and `/api/*`.
- Database: Supabase project `wyjnopgbdszzkehxside` (eu-west-1), reached over verified TLS through
  the session pooler.
- Function region: `dub1` (`regions` in `vercel.json`).
- Deployment source: branch `backend-deploy-hardening`, deployed with `vercel --prod` from the local
  tree. Protected refs `main`, `origin/main` and `recovery-57a694e` remain at
  `57a694e13d20718e3289b314a028fc359cfa4fcf`; nothing was rewritten or force-pushed.

## Architecture

| Layer | Host | Runtime note |
| --- | --- | --- |
| Web (`apps/web`) | Vercel static | `build:web` → `dist/web`; SPA fallback rewrite. |
| API (`apps/api`) | Vercel Function (`api/index.js`) | Express app mounted per invocation; no WebSocket, no timers. |
| State | Supabase PostgreSQL | One `saha_state` JSONB row, `SELECT ... FOR UPDATE`, strict TLS. |
| Realtime presence | **not deployed** | Needs a long-lived single instance (container host) or a managed pub/sub. |

## Vercel routing

Vercel's plain file-system functions do **not** support catch-all/priority routes outside Next.js:
`api/[...path].js` only matched one segment, so `/api/auth/me` returned a platform `404`. The
working pattern is a single function entry plus explicit rewrites:

- `api/index.js` imports the compiled handler from `apps/api/dist/serverless.js`.
- `vercel.json` rewrites:
  - `/api/(.*)` → `/api/index`
  - `/api` → `/api/index`
  - `/((?!api/).*)` → `/index.html` (SPA fallback that never swallows `/api`)
- `functions["api/index.js"]` sets `maxDuration: 60`.

The rewrite preserves `req.url`, so Express still sees the original `/api/...` path. Verified:
`/api/health` and `/api/auth/me` return JSON, unknown `/api/...` paths return the JSON `404`
handler, and deep SPA routes such as `/dashboard` return `text/html`.

## Serverless API entry

`apps/api/src/serverless.ts` mounts only the HTTP app:

- Production config is validated once per cold start (`assertProductionConfig`, `credentialMasterKey`,
  `initializeStore`).
- The world WebSocket server (`attachWorldServer`) and `startAttendanceJob` are **not** started;
  `main.ts` remains the entry for a long-lived container host.

## Cross-instance store semantics

A serverless host runs several short-lived instances, so an in-memory snapshot is not safe. The
PostgreSQL adapter (`apps/api/src/common/postgres-store.ts`) guarantees correctness per request:

- `Store.refresh()` reloads the committed snapshot; `serverless.ts` calls it before every request so
  writes from other instances are visible immediately.
- Each `mutate` opens a transaction, re-reads the row **inside** `SELECT ... FOR UPDATE`, applies the
  mutation to that fresh copy, then writes it back. A stale snapshot can never overwrite a newer
  commit.
- Writes in one process are still serialised through a queue.

Proof: two independent handler processes were started on ports 4100/4101. Registering on 4100 and
calling `GET /api/auth/me` on 4101 returned `200` for the same session; a bad password returned
`401`. `npm test` passes (140/140).

## Required environment variables (Vercel, production)

- `DATA_ADAPTER=postgres`
- `DATABASE_URL` — Supabase **session pooler** URI (port `5432`) with `sslmode=verify-full`.
- `SESSION_SECRET` — at least 32 characters (HMAC for reset codes).
- `CREDENTIAL_MASTER_KEY` — 64 hex characters or a long passphrase for the credential vault.
- `APP_URL` — the public origin, `https://virtual-office-saas-brown.vercel.app`.
- `COOKIE_SECURE=true`, `COOKIE_SAMESITE=none` — required for secure cookies.
- `PGSSLMODE=verify-full` — TLS is always verified; `disable` is rejected in production.
- `PGSSLROOTCA_B64` — base64 of the public Supabase root CA (`certs/supabase-root-ca.crt`). A
  serverless bundle cannot rely on a CA file path, so the adapter accepts an inline CA. `PGSSLROOTCA`
  (PEM string) is also supported; the container path uses `PGSSLROOTCERT` instead.
- `PG_POOL_MAX=2` — keep the pool small; many instances share the pooler connection budget.

`VITE_API_URL` and `VITE_WS_URL` are **not** needed: the web app uses relative `/api` paths on the
same origin. The WS URL falls back to the page origin, which simply stays offline on Vercel.

`NODE_ENV=production` is set by Vercel automatically. Never commit or print any of these values.

Set them without echoing secrets (values come from the local User environment):

```powershell
$v = "$env:APPDATA\npm\vercel.cmd"
foreach ($n in 'DATABASE_URL','SESSION_SECRET','CREDENTIAL_MASTER_KEY') {
  [Environment]::GetEnvironmentVariable($n, 'User') | & $v env add $n production
}
```

## Deploying

```powershell
$v = "$env:APPDATA\npm\vercel.cmd"
& $v --prod --yes     # builds API + web remotely, then aliases production
```

`vercel build` locally fails on the project's `"26.x"` Node setting; remote builds succeed, so deploy
and let Vercel compile. After deploying, remove `.vercel/.env.production.local` and `.vercel/output`
so downloaded secrets and build artifacts never linger in the tree.

Smoke test after every deploy:

1. `GET /api/health` → `200 application/json` with `"dataAdapter":"postgres"`,
   `"databaseUrlConfigured":true`.
2. `POST /api/auth/register` → `201`, then `GET /api/auth/me` with the returned cookies → `200`.
3. `POST /api/auth/login` → `200`, then `GET /api/auth/me` → `200`.
4. Unknown `/api/...` → `404 application/json`; `/dashboard` → `200 text/html`.
5. Browser: sign in at `/login` and reach `/app` with real data and no console errors.

## Production guards

Enforced by `apps/api/src/common/config.ts`, `common/store.ts` and `common/postgres-store.ts`:

- `NODE_ENV=production` requires `DATA_ADAPTER=postgres` and `DATABASE_URL`; local JSON is a
  development-only adapter and never a production fallback.
- `SESSION_SECRET` (<32 chars) and missing `APP_URL` fail startup before any request is served.
- TLS is verified by default; `PGSSLMODE=disable` is rejected in production and
  `rejectUnauthorized: false` does not exist in the codebase.
- A wrong password, missing TLS or unreachable database fails rather than degrading to JSON.

## Known limitations on Vercel

- **No WebSockets.** Hobby Functions are short-lived; `/ws/...` cannot upgrade. The virtual office
  shows `offline`/`reconnecting` instead of live presence. Login, data, organizations, attendance
  records, reports and messaging HTTP endpoints are unaffected.
- **Per-instance ephemeral state.** In-memory rate limits, OTP throttles and `WorldRegistry`
  presence are scoped to a single instance.
- **No scheduled attendance job.** `startAttendanceJob` is intentionally not run serverless, so
  automatic attendance status transitions do not fire on a schedule.

## Optional: single Node host for realtime (not deployed)

`Dockerfile` builds only the API and runs it as one non-root Node process (port `4000`, healthcheck
on `/api/health`). A long-lived single instance restores WebSockets, presence and the attendance
timer. Set the same variables; use `PGSSLROOTCERT=/app/certs/supabase-root-ca.crt` because the image
copies `certs/`. Presence and rate limiting are in-memory, so the service **must** stay one instance
(ADR-002).

```bash
docker build -t saha-api .
docker run --rm -p 4000:4000 \
  -e NODE_ENV=production -e PORT=4000 \
  -e APP_URL=https://virtual-office-saas-brown.vercel.app \
  -e COOKIE_SAMESITE=none -e COOKIE_SECURE=true \
  -e DATA_ADAPTER=postgres -e PGSSLMODE=verify-full \
  -e DATABASE_URL='postgresql://...' \
  -e SESSION_SECRET='<32+ random characters>' \
  -e CREDENTIAL_MASTER_KEY='<64 hex characters>' \
  saha-api
```

If a realtime host is added later, point the UI at it with `VITE_API_URL`/`VITE_WS_URL` (build-time)
and remove the `/api` rewrites in `vercel.json` so the static site stops proxying to the Vercel
Function. A free, no-card option is Back4App Containers, which needs a new account and the Back4App
Containers GitHub App authorized on `zeyadsaeed2025-wq/saha`; WebSocket support there is unverified.

## Not covered

- LiveKit, Google OAuth/Drive, SMS and payment providers remain external blockers.
- In-memory rate limiting and presence are correct only with a single long-lived instance.
- This document does not authorize paid services; those require explicit owner approval.

## Superseded notes

Earlier revisions of this file described a static-UI-only deployment where `/api/health` returned
HTML and no API ran. That is obsolete: the API is now a Vercel Function with PostgreSQL, and
`/api/health` returns JSON. GitHub Pages remains a static-only fallback and cannot run the API.
