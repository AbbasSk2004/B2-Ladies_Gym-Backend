# Deploying the backend

The gym's API: NestJS + PostgreSQL + Prisma. The frontend is a separate Next.js
application that reads from it.

Nothing in this document has been run against a production environment. It
describes what to do; it does not claim anything below has already been done.

---

## 1. What the API needs

### Required in every environment

| Variable | Notes |
|----------|-------|
| `NODE_ENV` | `production` on a real deployment, and load-bearing: a production boot **refuses to start** when `MAIL_TRANSPORT` is unset or `log`, when `MAIL_TRANSPORT=smtp` without `SMTP_HOST` or `MAIL_FROM`, when `PAYMENT_PROVIDER=mock`, when `COOKIE_SECURE` is false, when `CORS_ALLOWED_ORIGINS` contains a wildcard, or when `DEPLOYMENT_TOPOLOGY=cross-site` is paired with anything other than `COOKIE_SECURE=true`. Every one of those is a boot refusal, not a warning. |
| `DATABASE_URL` | `postgresql://user:password@host:port/database?schema=public` |
| `API_URL` | The public origin of this API. It is safe to set but **not load-bearing**: the only consumer of `config.apiUrl` is the startup log line in `src/main.ts`. Absolute and return URLs are not built from it. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated exact origins, and **order matters**: the first entry is the fallback return URL a payment provider sends a member back to (`src/core/http/return-url.ts` reads `allowedOrigins[0]`), and a supplied `returnUrl` is validated against this same allowlist. List the production frontend origin **first**. **Never a wildcard** — the config refuses to start with one, because this API is called with credentials and `origin: *` with credentials is both invalid and unsafe. |
| `DEPLOYMENT_TOPOLOGY` | `same-site` or `cross-site`. See §3. |
| `COOKIE_SECURE` | Must be `true` in production; the config refuses to start otherwise. |
| `ADMIN_EMAIL`, `ADMIN_PHONE` | Used by `npm run db:seed` to create the single administrative account. |
| `ADMIN_PASSWORD` | Used once, by the seed. Never commit it. |
| `FRONTEND_REVALIDATE_URL`, `FRONTEND_REVALIDATE_SECRET` | See §6. |

### Required in production only

| Variable | Notes |
|----------|-------|
| `MAIL_TRANSPORT` | `log` or `smtp`. **Required here**, and `log` is refused: the only mail this API sends carries a password-reset code, which is a live credential for the account it belongs to, and application logs are routinely shipped off the host. Use `smtp`. |
| `MAIL_FROM` | Required when `MAIL_TRANSPORT=smtp`. The built-in default uses a `.example` domain, which no receiving server will accept. |
| `SMTP_HOST` | Required when `MAIL_TRANSPORT=smtp`. Checked at boot rather than at the first send, so a transport that cannot deliver is found before a member cannot get back into her account. |
| `WHISH_WEBHOOK_SECRET` | Required **only when `PAYMENT_PROVIDER=whish`**. The config generates a random value in development and **refuses to start** in production without one *when Whish is the selected provider*; a deployment that takes no online payments is not asked for a credential it does not need. |
| `FRONTEND_REVALIDATE_SECRET` | Same rule as `WHISH_WEBHOOK_SECRET`: generated outside production, required in it. |

### Optional, with working defaults

Connection pool size (`DATABASE_CONNECTION_LIMIT`, `DATABASE_POOL_TIMEOUT`),
session lifetimes, Argon2 parameters, reset-code policy, throttling
(`THROTTLE_ENABLED`), CSRF header name and value
(`CSRF_HEADER_NAME` / `CSRF_HEADER_VALUE`), and `TRUST_PROXY_HOPS`.

Two have a default whose value carries real consequence, and both are worth
reading before a deployment:

* `PAYMENT_PROVIDER` defaults to **`disabled` in production** and `mock`
  everywhere else, because no single value is right for both. `disabled` is a
  real provider, not an absence: it refuses every online attempt by name and
  rejects every webhook, and desk (cash) payments are unaffected. It is the
  honest default until the Whish adapter is implemented and verified against a
  sandbox. `mock` is refused in production outright.
* `TRUST_PROXY_HOPS` is an integer from `0` to `5`, default `1` — how many
  proxies in front of the process may be believed when deriving the client
  address from `X-Forwarded-For`. It is a hop **count**, never a boolean:
  `trust proxy: true` believes a header any client can set, which turns the
  per-IP rate limit into a rate-limit bypass. Set it too low and every client
  shares one bucket; too high and a forged header becomes the client address.
  How to confirm the real number for a deployment is in §10, and it is **not yet
  verified** for Compute.

`.env.example` lists every one with a comment. `redacted()` prints the whole
configuration at boot with every secret replaced, so a startup log confirms what
was read without printing a credential.

### One host spelling, everywhere

`CORS_ALLOWED_ORIGINS`, `API_URL` and the frontend's `API_URL` must use the
**same** host spelling. `localhost` and `127.0.0.1` are different sites to a
browser, so a session cookie set for one is not sent to the other and every
authenticated request silently looks signed out.

The admin and member portals avoid the problem by construction: the browser calls
`/api/v1/...` on the site's own origin and Next proxies it (see the frontend's
`next.config.ts`), so the cookie is first-party whatever hostname the site was
reached on. `CORS_ALLOWED_ORIGINS` still matters for anything that calls the API
directly.
Local development uses `localhost` throughout.

---

## 2. Migrations and startup

```bash
npm ci
npm run contract:emit                     # emits the contract; ORM 8 has no `prisma generate`
npx prisma db migrate --db "$DIRECT_URL"  # applies pending migrations; never resets
npm run build
npm run start:prod                        # node dist/src/main
```

`npm run start:prod` targets `dist/src/main.js`. The build root is the project
directory (the tsconfig includes `prisma/` and `test/` as well as `src/`), so the
compiled entry point sits one level deeper than a default Nest layout.

`npm run contract:emit` is what replaced the removed `prisma generate`: Prisma
ORM 8 has no such command, and the generated client is not committed, so the
contract must be emitted before a typecheck or a build. `npm run build` already
runs it as its `prebuild` step, so the explicit line above is belt-and-braces,
but `npm run typecheck` relies on it too.

**Order matters:** migrate before starting. The application does not migrate on
boot, deliberately — a process that changes the schema while other instances are
running is a race, and one that half-applies a migration on a failed deploy is
worse.

`npx prisma db verify --db "$DIRECT_URL"` reports whether a database is up to
date. It is read-only and safe to run against production. It checks the database
marker and then that the live schema matches the emitted contract, with three
exit codes worth knowing: **0** means it matches, **2** that the check could not
run, and **4** that the marker or the schema has drifted. `npx prisma db schema
--db "$DIRECT_URL"` prints the live schema without changing anything.

`$DIRECT_URL` above is the **direct** connection URL, not the pooled one — the
same split §9.5 describes. Migrations and admin tooling use the direct hostname;
application traffic uses the pooled one.

### A note on `.env`

The server **does** read `.env` today — but only because `src/core/config/load-env.ts`
exists and `src/main.ts` imports it first. That module is not decoration. Prisma
6 loaded `.env` as a side effect of importing `@prisma/client`; Prisma ORM 8
removed both that client and the behaviour, so without this module the
application boots straight into

    ConfigError: Missing required environment variable DATABASE_URL.

The import is placed before `./app.module` deliberately: imports are evaluated
before the importing file's body, and `src/core/prisma/db.ts` builds its
connection pool from `process.env.DATABASE_URL` at module scope, so the
environment must be populated before anything reads it. A real environment
variable still wins over the file, so production and CI are unaffected.

**Do not rely on the file in production**: set the variables in the environment
(systemd unit, container env, orchestrator secret) rather than shipping a `.env`
file to the deployment.

---

## 3. Cookies, CSRF and the deployment topology

`DEPLOYMENT_TOPOLOGY` is the single decision that governs cookie and CORS
behaviour. Everything else is derived from it.

| | `same-site` (recommended) | `cross-site` |
|---|---|---|
| Shape | `gym.example` + `api.gym.example` | API on an unrelated domain |
| Cookie | first-party, `SameSite=Lax` | forces `SameSite=None; Secure` |
| CSRF | custom-header check | custom-header check, and it matters more |
| Config guard | — | refuses to start without `COOKIE_SECURE=true` |

**Prefer `same-site`.** `SameSite=None` re-opens CSRF on every state-changing
route and is materially harder to get right. If the API must live on another
domain, put a BFF route in the frontend instead.

When `COOKIE_SECURE=true` the session cookies take the `__Host-` prefix, which
browsers only honour on a Secure cookie — so plain-HTTP local development
correctly gets an unprefixed cookie rather than no session at all.

### CSRF

Every state-changing request from a browser must carry
`x-requested-with: gym-portal` (or whatever `CSRF_HEADER_NAME` /
`CSRF_HEADER_VALUE` are set to). This is a second, independent control behind
`SameSite=Lax`: a cross-origin form post cannot set a custom header.

The payment webhook is exempt and authenticates by signature instead. Nothing a
browser calls is exempt.

### Security headers, throttling, validation

Helmet sets a deny-by-default CSP, `frame-ancestors: none`, `no-referrer`, and
HSTS in production. Throttling is on by default with tight per-route limits on
the auth endpoints. The global validation pipe rejects any undeclared property,
so a body carrying an extra field is a 422 rather than a silently ignored one.

Throttling keys on the client address, and that address is derived from
`X-Forwarded-For` according to `TRUST_PROXY_HOPS` — how many proxies in front of
the process may be believed. It is a hop count, never a boolean, and the value
that does not match the deployment is the dangerous one: too low and every
client shares a single rate-limit bucket; too high and a forged header becomes
the client address, which is a rate-limit bypass rather than a rate limit. §10
describes how to confirm the real number.

---

## 4. Content

The website's content lives in the database and is imported by an explicit,
idempotent script — not by the application at start-up, and not by the seed.

```bash
npm run content:bootstrap              # fills gaps; overwrites nothing
npm run content:bootstrap -- --overwrite   # also replaces present values
```

It creates what is missing, fills fields that hold nothing, and **never
overwrites a value that is already set**. Anything it finds holding a different
value is printed under `DIVERGED` and left exactly as it is, because deciding
which side is right is a judgement about the business rather than a migration
step. A run that leaves a plan without a price label exits non-zero.

Re-running is a no-op: the second run reports `created 0, filled 0`.

See `docs/content-import.md` for what is imported, from where, and the exact
prices.

### The seed is not the import

`npm run db:seed` creates the administrator, the locker keys and a little
development sample data. It is guarded by `NODE_ENV` and creates nothing in
production. It does share the canonical content module with the import, so a
development database and a deployed one are given the same content by the same
code.

---

## 5. Health and readiness

| Endpoint | Authenticated | Touches the database | Answers |
|----------|---------------|----------------------|---------|
| `GET /health` | no | no | liveness |
| `GET /ready` | no | yes | readiness |

`/health` deliberately never touches the database: a database outage must not
make an orchestrator kill a healthy process, which would turn a recoverable
dependency failure into an outage of its own.

`/ready` answers **503** when the database is unreachable, not 200-with-a-sad-body.
The status code is the contract — an orchestrator reads it and stops sending
traffic. Neither endpoint exposes a connection string, a version, or any member
data.

Everything under `/api/v1` is prefixed; health and readiness are not.

### Recovering from an API or database outage

1. `GET /ready` returns 503 → the database is the problem. Check the PostgreSQL
   service, then the connection string and pool settings.
2. `/ready` returns 200 but the frontend shows errors → check `CORS_ALLOWED_ORIGINS`
   against the exact origin the browser is using, and that `NEXT_PUBLIC_API_URL`
   uses the same host spelling.
3. The public website shows a 500 → `API_URL` is wrong on the frontend, or the
   content was never imported. There is no fallback content by design; the error
   is the correct behaviour.
4. Signed-in requests behave as though signed out → the cookie is not being sent.
   Usually a host-spelling mismatch, or `COOKIE_SECURE=false` on an HTTPS site.

---

## 6. Cache revalidation

The public website caches its content for an hour and tags it by section. After a
publish commits, the backend POSTs to `FRONTEND_REVALIDATE_URL` with the affected
tags and an `x-revalidate-secret` header.

* The call happens **after** the transaction commits, never inside it. A network
  call held open inside a transaction keeps a row lock and a connection, and if it
  fails it would roll back a perfectly valid change.
* It targets an allowlist of tags and nothing else. An unrecognised tag is
  dropped rather than passed through.
* A failure does not throw and does not roll anything back. It is logged in full,
  and the change reaches the site on its own within the revalidation window — or
  immediately on the next successful publish. **That is the recovery path.**
* The secret must match `REVALIDATE_SECRET` on the frontend, and it is never
  logged or returned.

If revalidation is unconfigured, publishes still succeed and the site picks the
change up on its hourly timer.

---

## 7. Backups

The nightly `.github/workflows/db-backup.yaml` prepares private Backblaze B2
backups at the existing **23:00 UTC** schedule, with manual dispatch available.
It uses `scripts/db-backup.mjs` and `scripts/backblaze-upload.mjs`; the shell
backup command remains a compatibility wrapper. Each dump has a UTC timestamp,
random UUID, custom-format compression, SHA-256 checksum and JSON manifest.
The workflow validates archive readability and verifies uploaded size and
downloaded SHA-256. It never deletes historical backups, commits, or pushes.

See [Backups and production version cleanup](backups-and-version-cleanup.md)
for the six required secrets, restricted private-bucket key, PGDG PostgreSQL 18
client installation, lifecycle retention, and the conditional-write capability
gate. The Backblaze conditional PUT header requires an isolated bucket test
before `BACKBLAZE_CONDITIONAL_WRITE_VERIFIED=true` is set. Unconfigured or
unverified cloud setup fails before any database dump. Bucket lifecycle settings
own retention; the former ten-archive deletion and heartbeat commit jobs were
removed. If GitHub disables scheduled workflows after public-repository
inactivity, re-enable them manually and verify the next backup run.

Use `scripts/db-restore-rehearsal.mjs` for verification into a new, empty
**localhost** database named `ladies_gym_restore_*`. Supply its connection through
`RESTORE_DATABASE_URL`; the script checks the checksum and archive before an
atomic restore and refuses remote or nonempty targets. The runbook includes
representative row and constraint verification, plus exact scratch cleanup.
`scripts/db-restore.sh` remains an operator disaster-recovery utility and is not
used by automated backups or rehearsals.

No real Backblaze upload or object-storage restore has been performed during
this preparation. Production-sized data and cloud recovery remain explicit
handoff requirements. The backup connection needs a read-only PostgreSQL role
with the required application table/sequence access and correct SSL options.

---

## 8. External blockers

These are **not** configured, and nothing in this repository pretends otherwise.

| Blocker | State |
|---------|-------|
| **Live Whish credentials** | None. Online payments are explicitly **disabled** — `PAYMENT_PROVIDER=disabled`, the production default — rather than mock. `disabled` refuses every online attempt by name and rejects every webhook; desk (cash) payments are unaffected. The Whish adapter is deliberately incomplete — see the note in the backend README. Online payments must stay fail-closed until the provider's API documentation, merchant id and webhook secret exist. |
| **Provider verification** | No real provider call has been made. `disabled` keeps no ledger and returns nothing; `whish` will not even start without `WHISH_BASE_URL` and `WHISH_MERCHANT_ID`. |
| **Mail** | Enforced at boot: production refuses `MAIL_TRANSPORT=log` and will not start without `smtp` and a real `SMTP_HOST` and `MAIL_FROM`. The remaining blocker is **real SMTP credentials and a verified send** — until those exist the configuration is enforced but no reset code can actually be delivered. |
| **Admin password** | The administrator's password is the **sole** boundary on the admin account — there is no second factor and no account lockout, and the account has full authority over payments, member data and the website. It must be long, unique and not reused anywhere else, and it must never be committed or logged. Rotate it with the seed's `--reset-admin-password`. |
| **Object-storage backups** | The workflow is written; the Backblaze bucket and secrets do not exist yet. Until they do, the nightly job **fails on purpose** rather than reporting a backup it did not store. |
| **Monitoring and alerting** | Not configured. `/health` and `/ready` are what an orchestrator would poll; nothing polls them today. |
| **A restore drill against production data** | Still not performed. `prisma postgres backup list` and `prisma postgres backup restore` exist in this CLI version, so the platform does take backups, but plan coverage and retention are **not verified** and no restore has been rehearsed against a production-sized dataset. |

Nothing above should be described as operational until it has been configured and
verified.

---

## 9. Prisma Compute (Prisma Composer)

Prisma Compute has **no Dockerfile path**. It deploys through **Prisma
Composer**: TypeScript declarations (`compute/module.ts`, `compute/service.ts`)
plus a `composer` section in `prisma.config.ts`, deployed with `prisma deploy`.

The platform makes one demand that shaped this entire section: Composer does not
build, and with the default `dependencies: 'bundled'` the deploy **copies one
file and ships no `node_modules` at all**. Everything except runtime built-ins
(`node:*`, `bun:*`) must be inlined. Anything left unresolved fails at *boot*,
not at deploy.

### 9.1 What had to change, and why

Two dependencies could not be inlined, because each is a `require()` of a
platform-specific binary on disk rather than a module:

| Was | Now | Why |
|-----|-----|-----|
| Prisma's Rust query engine (`libquery_engine-*.so.node`) | `engineType = "client"` + `@prisma/adapter-pg` | Removes the engine binary. The client talks to PostgreSQL through the pure-JavaScript `pg` driver. |
| `@node-rs/argon2` (N-API `.node` addon) | `hash-wasm` | The reference Argon2 C implementation compiled to WebAssembly, carried inline as base64. |

Neither change alters behaviour, and both are covered by tests:

- **Prisma.** `engineType = "client"` is paired with the `prisma-client`
  generator, *not* `prisma-client-js`. The difference matters: `prisma-client-js`
  emits a side-car `query_compiler_bg.wasm` read with `fs.readFileSync`, while
  `prisma-client` embeds the compiler as a base64 string inside an ES module,
  which a bundler inlines. `moduleFormat = "cjs"` because the application is
  CommonJS. P2002/P2025 codes, `$transaction`, isolation levels, nested writes
  and JSON filters are unaffected — the integration suite exercises each.
- **Passwords.** `test/password-hashing.unit.spec.ts` pins five hashes produced
  by `@node-rs/argon2` 2.2.2 *before* it was removed, and asserts they still
  verify. **No member's stored password is invalidated.** Argon2id parameters
  (m=19456, t=2, p=1) and the PHC string format are unchanged.

### 9.2 Historical job-locking rewrite — superseded November 10

The November 10 cleanup removed the backend's cron jobs, polling recovery,
`JOBS_ENABLED` setting and lifetime Compute guard. External scheduling is
explicitly deferred. The former job-lock runtime helpers and their dedicated
tests were removed; the historical `job_locks` database table remains inert,
so this cleanup requires no schema migration. The account of the earlier
pooling fix below is retained as migration history, not a deployment step.

`AUTOMATION_TASKS_ENABLED` remains `false` by default. Task bootstrap and due
dispatch are authenticated manual admin operations; see
[event-driven-automation.md](event-driven-automation.md). WhatsApp recovery is
available through the bounded `POST /api/v1/admin/whatsapp/events/process`
operation. There is no automatic background recovery when the API is idle.
Payment settlement now commits its subscribed membership/class effects in the
same database transaction. Operators can verify and repair one known payment
through `POST /api/v1/admin/payments/:id/reconcile`; the broad payment sweep
has been removed. The separate GitHub database-backup schedule is unchanged.

The scheduled jobs used `pg_try_advisory_lock` / `pg_advisory_unlock`. That is
**broken against a transaction-pooled connection**, which is what Prisma
Postgres provides (PgBouncer in transaction mode). A session-level advisory lock
belongs to a backend *session*, but acquire, job and release are three separate
statements the pooler may route to three different backends. The unlock lands on
a session that never held the lock, returns false, and is discarded — while the
lock stays held on the original session. **The job then never runs again and
nothing reports a problem.**

Wrapping the job in one transaction is not an option either: jobs send email and
call the payment provider, and no transaction here may contain a network call.

The replacement at that time was a durable lease in `job_locks`, acquired and released by
single self-contained statements, so it is correct under any pooling mode:

- **Self-healing.** The lease carries `expires_at`, so a process that dies
  mid-job leaves a row that lapses. An advisory lock could be held forever.
- **Holder-scoped release.** A release deletes only its own row, so a job that
  overran its lease cannot delete a lock a *second* instance legitimately took.

Before its removal, `test/job-locking.int.spec.ts` covered acquisition,
contention (ten concurrent acquires, exactly one winner), release, error
recovery, expiry and takeover.

### 9.3 Build

```bash
npm ci
npm run contract:emit      # emits the contract and generated client — ORM 8 has no `prisma generate`
npm run build:compute      # writes dist-compute/server.mjs
```

`npm run build:compute` produces **one file**, `dist-compute/server.mjs`
(~7.6 MB, mostly the inlined WASM query compiler). It is genuinely one file —
`bun build` inlines every dependency — but that file **cannot be booted
standalone**, and it is worth saying so plainly rather than implying a check
that does not work. The bundle's first import is `compute/platform-env.ts`, which
takes the database URL from Composer (`service.load().db.url`); with no Composer
context to read, the process stops before the application is ever reached:

    missing required config param "url" (env COMPOSER_DB_URL)

Setting `DATABASE_URL` in the shell does not help, because the platform value is
bound over it. A Composer service cannot be run outside Composer; the way to
exercise the bundle locally is `prisma dev compute/module.ts`, which lets the
platform supply the same resources a deploy does.

### 9.4 Configuration

Composer owns two values, and `compute/server.ts` takes them from the platform
rather than from configuration:

- **The database.** `deps.db = rawPostgres()` — the URL arrives via
  `service.load()`. Operational consequence: with `rawPostgres` the application
  owns its client, so **Composer does not apply migrations**. See 9.5.
- **The port.** `service.port()`. The port is explicitly outside the input
  schema and must never come from `process.env`.

Everything else is configuration, supplied as platform environment variables for
the branch. These must be set before deploying, or the application refuses to
start — deliberately, using the same validation that runs locally:

| Variable | Production value |
|----------|------------------|
| `NODE_ENV` | `production` |
| `COOKIE_SECURE` | `true` — the config refuses to start otherwise |
| `CORS_ALLOWED_ORIGINS` | The frontend's exact origin. Never `*`. |
| `DEPLOYMENT_TOPOLOGY` | `same-site` if frontend and API share a registrable domain, else `cross-site` |
| `API_URL` | The deployed service URL |
| `WHISH_WEBHOOK_SECRET` | Required in production |
| `FRONTEND_REVALIDATE_URL`, `FRONTEND_REVALIDATE_SECRET` | Required in production |
| `HOST` | Set by `compute/server.ts` to `0.0.0.0`; do not override |

```bash
npx prisma project env add NODE_ENV=production --role production
npx prisma project env add COOKIE_SECURE=true --role production
# ... one per variable above. Values are write-only and never printed back.
```

### 9.5 Deploy

```bash
npx prisma auth login              # browser flow; or set PRISMA_SERVICE_TOKEN in CI
npx prisma auth whoami

npx prisma deploy compute/module.ts --stage preview/prisma8
```

The root module name is `b2-ladies-gym-backend`, matching the existing Prisma
Console project. `prisma.config.ts` pins its workspace and the intended
`eu-west-3` (Europe/Paris) region for the Prisma Cloud extension. An existing
project keeps its configured region. The explicit `--stage preview/prisma8`
targets only the preview branch; omitting `--stage` targets production.

`deploy` does not build — run `npm run build:compute` first, every time.

**Then apply migrations.** Composer does not do this for a `rawPostgres`
dependency:

```bash
npx prisma db migrate --db "$DIRECT_URL"    # replay the pending on-disk migrations
npx prisma db verify  --db "$DIRECT_URL"    # exit 0 = marker and schema match the contract
```

Use the **direct** connection URL, not the pooled one — migrations through the
pooler fail. The same split applies at runtime: application traffic uses the
pooled URL; migrations and admin tooling use the direct one.
`prisma postgres connection list <database>` shows the connections without
exposing any secret, and `prisma postgres connection create <database>` prints a
fresh URL exactly once — that is the value to use here.

### 9.6 Verify after deploying

```bash
curl https://<service-url>/health          # liveness, no DB
curl -i https://<service-url>/ready        # 200 + {"database":true}; 503 if the DB is unreachable
curl https://<service-url>/api/v1/plans    # a real read through the adapter
npx prisma service logs <service> --follow
```

`/ready` returning 200 is the meaningful check. `/health` only proves the process
is up.

### 9.7 Limits, backups and rollback

**Free plan.** 200k database operations/month, 1.01 GB storage, 1M requests, 10
pooled + 10 direct connections, scale-to-zero when idle. Because Compute scales
to zero, idle connections are closed and the next query can raise `ECONNRESET`;
`compute/server.ts` installs `uncaughtException` / `unhandledRejection` handlers
so a dropped idle connection is a slow request rather than a crash loop. Expect a
cold start after idle periods.

**Backups.** This CLI version exposes `prisma postgres backup list <database>`
and `prisma postgres backup restore <database>`, and the platform takes backups
automatically — there is no backup-create command. Whether the **plan in use**
covers them, and for how long, is **not verified**; confirm the retention window
with `prisma postgres backup list` before relying on it. Independently, the
nightly workflow in §7 is the application-level export and still depends on
Backblaze being configured, which it is not. Establish both before the gym relies
on the deployment.

**Rollback.** Composer converges: redeploy a previous build, or roll the service
back to a previous version from the Console. Rolling back the *application* is
safe. Rolling back a *migration* is not automatic — every migration here is
additive, so a bad one is recovered by writing a compensating migration, never by
reverting history. **Never run `prisma db init` against the deployed database,
and never a reset**: `db init` is a separate bootstrap flow, and a reset drops the
schema.

**Tearing down.** There is no `prisma destroy` command. Use the `destroy`
operation from `@prisma/composer/control` with an explicit `target`. Destroying
production deletes the production branch's resources once the project is empty. A
failed first deploy creates nothing to clean up.

---

## 10. Production launch runbook

The steps below are in the order they must be taken, and the order is part of the
procedure rather than presentation: several of them create the protection that
makes a later step safe, and the deploy workflow never runs a migration, so every
schema step here is a deliberate operator action. Do not reorder.

### 10.1 Arm the approval gate

1. In the repository, **Settings → Environments → New environment**, create one
   named exactly `production`. Nothing else gates the production job: the
   workflow declares `environment: production` on `deploy-production`, but GitHub
   pauses a job before its first step **only when that environment has Required
   reviewers configured**.
2. Add the reviewers who must approve a production deploy. **An environment that
   merely exists — including one GitHub auto-creates on first use — has no
   protection rules and gates nothing.** Until reviewers are listed, the
   production job runs straight through.
3. Protect `main` (Settings → Branches, or a Ruleset): require a pull request and
   passing checks before merge, and forbid force-pushes and deletions. `main` is
   the repository's default branch, and the deploy action treats a push to it as a
   **production** deploy, so an unprotected `main` is an unprotected production.

### 10.2 Connect the repository and confirm the target

```bash
npx prisma auth login          # browser flow; or set PRISMA_SERVICE_TOKEN in CI
npx prisma auth whoami
npx prisma git connect
npx prisma branch list
```

`prisma auth login` establishes the session and `whoami` confirms which account is
acting. `git connect` registers this repository with the Prisma project, which is
what enables GitHub OIDC and lets the deploy action derive the stage from the
branch. `prisma branch list` lists the Platform branches — each maps to a Git
branch, and the **production** branch is the one serving live traffic, so it must
correspond to `main`.

The project is `b2-ladies-gym-backend`, id `oylx84p1wtsdq915hgeafuax`, in
workspace `lduo6jagorlymxj35etpbphq`, region `eu-west-3`.

### 10.3 Set production environment variables

Create each one in the **production** scope:

```bash
npx prisma project env add NAME=value --role production
```

Values are **write-only**: `prisma project env add` stores a value and never
returns it, and `prisma project env list` shows names and ids only, never values.
There is no command that reads a value back, so a mistyped secret is corrected by
re-adding the variable, not by reading the old one — and a secret must never be
copied into this document, a commit or a log.

| Variable | Why |
|----------|-----|
| `NODE_ENV` | `production`. Every boot refusal in §1 hangs off this. |
| `API_URL` | The public origin of the API. Only the startup log line consumes it today; set it correctly anyway. |
| `CORS_ALLOWED_ORIGINS` | The frontend's exact origin, listed **first**. The first entry is the payment fallback return URL, and a supplied `returnUrl` is validated against this list. Never `*`. |
| `DEPLOYMENT_TOPOLOGY` | `cross-site` if the API lives on a different registrable domain from the frontend, else `same-site`. |
| `COOKIE_SECURE` | `true`; the config refuses to start otherwise. |
| `ADMIN_EMAIL`, `ADMIN_PHONE`, `ADMIN_FIRST_NAME`, `ADMIN_FAMILY_NAME` | The administrator account, read by the seed. |
| `ADMIN_PASSWORD` | The administrator's password — strong, unique, supplied through the environment, never committed and never logged. It is the only credential protecting the admin account. |
| `MAIL_TRANSPORT` | `smtp`; `log` is refused in production. |
| `MAIL_FROM` | The From header; must not be a `.example` address. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` | The SMTP relay the reset codes are sent through. |
| `FRONTEND_REVALIDATE_URL`, `FRONTEND_REVALIDATE_SECRET` | The cache-revalidation target and the shared secret (§6). |
| `PAYMENT_PROVIDER` | `disabled` until the Whish adapter is implemented and verified. |
| `TRUST_PROXY_HOPS` | The proxy hop count for this deployment — confirm it in 10.9. |

Leave `WHISH_*` unset until the adapter is implemented: `PAYMENT_PROVIDER=disabled`
needs none of them, and a Whish deployment is refused at boot without
`WHISH_BASE_URL` and `WHISH_MERCHANT_ID`.

Before deploying, check the set against the contract without shipping it:

```bash
npm run preflight -- --env-file .env.production.local
```

`npm run preflight` (`tsx scripts/preflight-env.ts`) validates an environment
against the configuration contract and prints variable **names only, never
values**. It validates the environment it runs in, so run it against a local file
that mirrors the Console set. It **cannot** validate Prisma Console values,
because those are write-only. The deployment validates its own environment at
boot, so a service answering `/health` has already passed these same checks.

### 10.4 Inspect the production database — read-only, first

Never migrate a database you have not looked at. Every command here writes
nothing.

```bash
npx prisma postgres list
npx prisma postgres show <database>
npx prisma db schema --db "$DIRECT_URL"
npx prisma db migrate --db "$DIRECT_URL" --show
```

`prisma postgres list` and `prisma postgres show` report metadata **without any
secret value**. `prisma db schema` is **always read-only** and prints the live
schema as a tree or JSON. `prisma db migrate --show` gives a **read-only preview**
of the migration route it would take and writes nothing. Read that preview: if it
does not describe the change you intend, stop here.

### 10.5 Apply the baseline — only when it is the right database, and it is empty

Only when 10.4 showed the correct production database, it is empty of application
schema, and `--show` listed a pending baseline:

```bash
npx prisma db migrate --db "$DIRECT_URL"
npx prisma db verify --db "$DIRECT_URL"    # expect exit 0
```

`prisma db migrate` applies the pending on-disk migrations in canonical order and
writes the contract marker. `prisma db verify` then checks the marker and that
the live schema matches the contract: **0** matches, **2** the check could not
run, **4** drift or a marker finding. Only exit 0 is success.

─── WHAT NOT TO DO ───

* Never run this against a database you have not positively identified as the
  production one.
* Never substitute `prisma db init` — it is a separate bootstrap flow, not
  migration replay.
* Never substitute `prisma db sign` — signing records that the current schema is
  intended; it cannot create a missing migration graph, and using it to silence a
  verification failure hides exactly the finding you must act on.
* Take a backup first where the plan allows (`prisma postgres backup list`).

### 10.6 Deploy from `main`, and confirm the workflow migrated nothing

Push or merge to `main`. The workflow runs `verify`, then `deploy-production`,
which **pauses at the `production` environment** until a required reviewer
approves it; approve the run in the Actions tab. The workflow derives the stage
from the branch, so no `stage` input is passed and `main` means production.

The workflow **never runs a migration**, by design. Confirm that from the run
summary — it states that the production database was not migrated by the
workflow. If a schema change is still pending, that is a separate operator step:
§11.

### 10.7 Bootstrap the administrator

Seed production with the administrator and nothing else:

```bash
npm run db:seed -- --admin-only
```

`--admin-only` creates the administrator only — no sample data, no content, no
lockers. The password must be a strong, unique value supplied through
`ADMIN_PASSWORD` in the environment, never committed and never logged. The seed
refuses to promote an existing non-`ADMIN` account to `ADMIN`, and never resets an
existing password unless `--reset-admin-password` is passed. It hashes with the
application's own `hashPassword` (Argon2id), so the credential it writes is the
one the running API will verify.

The `ADMIN_*` variables it reads are `ADMIN_EMAIL`, `ADMIN_PHONE`,
`ADMIN_PASSWORD`, `ADMIN_FIRST_NAME`, `ADMIN_FATHER_NAME` and
`ADMIN_FAMILY_NAME`.

Then verify the admin sign-in works with the real password — not merely that the
row exists. Sign-in is email and password only: there is no second factor.

### 10.8 Import approved public content only

```bash
npm run content:bootstrap
```

`npm run content:bootstrap` imports only the canonical public content and never
overwrites a value that is already set; it is separate from the seed and is not
run at start-up. Import **approved, published public content only**. Never copy
preview or development **users, password hashes, sessions, test members,
payments, private submissions, notifications or audit history** into production —
those are per-person data rather than content, and the bootstrap script does not
carry them in any case.

### 10.9 Attach the custom domain

```bash
npx prisma service domain add api.b2-ladies-gym.com --service api
```

Registering the domain adds it to the service's **production** branch. The
command then reports the DNS record to create — for a hostname like this it is a
**CNAME**, and it must be the one the CLI reports: create **exactly that record**
at Cloudflare, and do not infer a target from anywhere else. Then wait for the
certificate:

```bash
npx prisma service domain wait api.b2-ladies-gym.com --service api
npx prisma service domain show api.b2-ladies-gym.com --service api
```

`wait` blocks until the domain is active or failed; `show` confirms the
certificate state. If it fails, `npx prisma service domain retry
api.b2-ladies-gym.com --service api` re-attempts.

─── CLOUDFLARE PROXYING AND `TRUST_PROXY_HOPS` ───

A **proxied** Cloudflare record (orange cloud) inserts Cloudflare's own proxy into
the request path, which changes the `X-Forwarded-For` chain the application sees —
and that chain is precisely what `TRUST_PROXY_HOPS` describes. Attaching the
domain is therefore the moment to re-verify the hop count. A proxied record adds
one hop over a DNS-only (grey-cloud) record. Confirm the real number for this
deployment by making a request from a known client address and inspecting the
client address the application derives — log `req.ip`, or watch whether per-client
rate limits separate two clients. Set `TRUST_PROXY_HOPS` to the depth that yields
the true client address, and no higher: too low and every client shares one bucket,
too high and a forged header is believed. This is **not yet verified** for
Compute.

### 10.10 Point the frontend at production

* Set `API_URL` to the verified production API origin
  (`https://api.b2-ladies-gym.com`).
* Set `CORS_ALLOWED_ORIGINS` to the frontend origin (`https://b2-ladies-gym.com`),
  listed **first** — it is the payment fallback return URL.
* Set the frontend revalidation URL and the shared secret so a publish invalidates
  the site's cache (§6).
* Confirm Vercel's **Production** environment uses the production API and never the
  preview `*.prisma.build` endpoint.

### 10.11 Post-deploy verification

```bash
curl -sS https://api.b2-ladies-gym.com/health
curl -sS -o /dev/null -w '%{http_code}\n' https://api.b2-ladies-gym.com/ready
curl -sS https://api.b2-ladies-gym.com/api/v1/plans | head -c 200
npx prisma service logs api --follow
```

`/health` proves the process is up and touches no database. `/ready` is the
meaningful check: **200** means the database is reachable through the pooler,
**503** means it is not. The `plans` read exercises the adapter end to end. Keep
the logs open while the first real traffic arrives.

### 10.12 Rollback

```bash
npx prisma service version rollback api
```

puts production back on the previous version without rebuilding. The application
can also be replaced by redeploying a previous build — Composer converges, so a
failed deploy leaves the previous version serving.

Migrations are **not** rolled back automatically. Every migration here is
additive, so a bad one is recovered by writing a **compensating migration**, never
by `db init` or a reset, both of which would drop or re-bootstrap the schema.

---

## 11. Migrating a hosted database

This is the operator procedure for applying schema changes to a hosted database,
preview or production. The deploy workflow never migrates one, and neither does
Composer — the database is declared with `rawPostgres()` — so this is always a
deliberate, manual action.

### Get a direct connection URL

```bash
npx prisma postgres connection create <database>
```

`prisma postgres connection create` prints the connection URL **exactly once** —
capture it and store it securely; nothing here or anywhere else can read it back.
Give each consumer (the application, CI, a teammate) its own connection.
`prisma postgres connection list <database>` shows the existing connections as
metadata without exposing any secret. The URL migrations use is the **direct**
one, never the pooled one.

### Confirm it is the right database

A database is branch-bound, and the wrong connection URL is the single most
expensive mistake in this procedure. Before touching anything, compare the
resource to the branch and project you intend to change:

```bash
npx prisma postgres show <database>          # metadata, no secrets
npx prisma branch list                       # which branch it belongs to
npx prisma db schema --db "$DIRECT_URL"      # what is actually in that database
```

`prisma db schema` is decisive: it prints the live schema read-only, so what you
are about to migrate is what you see.

### Preview the route, then apply

```bash
npx prisma db migrate --db "$DIRECT_URL" --show   # read-only preview of the route
npx prisma db migrate --db "$DIRECT_URL"          # apply the pending migrations
```

`--show` writes nothing. `prisma db migrate` replays the on-disk migration graph
in canonical order and never invents an edge. It is **not** `db init`, **not**
`db sign` and **not** `db update` — those are different operations and are not
substitutes for migration replay. Recover a bad migration with a compensating
migration, never a reset.

### Verify

```bash
npx prisma db verify --db "$DIRECT_URL"
```

Exit codes: **0** — the marker and live schema match the contract, success.
**2** — the check could not run (for example an unreachable database); fix the
environment and re-run, and do not treat it as a pass. **4** — drift or a marker
finding.

### If `db verify` reports drift

**Stop.** Do not run `prisma db sign` to silence it — signing records that the
present schema is intended, which converts a real finding into a hidden one
without changing the database. Investigate the difference between the live schema
and the contract, decide which side is correct, and resolve it with a migration (a
compensating one when the database has moved ahead of the contract). Only then
re-verify.

### The rule that never bends

The deploy workflow **never migrates a hosted database**, and Composer does not
either. Applying a schema change to a live database is always a deliberate
operator action, taken against a database you have positively identified, with a
backup where the plan allows.
