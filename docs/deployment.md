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
| `NODE_ENV` | `production` on a real deployment. Three checks change behaviour when it is: cookies must be Secure, a weak admin password is refused, and the Whish webhook secret must be set. |
| `DATABASE_URL` | `postgresql://user:password@host:port/database?schema=public` |
| `API_URL` | The public origin of this API. Used in emails and for absolute URLs. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated exact origins. **Never a wildcard** — the config refuses to start with one, because this API is called with credentials and `origin: *` with credentials is both invalid and unsafe. |
| `DEPLOYMENT_TOPOLOGY` | `same-site` or `cross-site`. See §3. |
| `COOKIE_SECURE` | Must be `true` in production; the config refuses to start otherwise. |
| `ADMIN_EMAIL`, `ADMIN_PHONE` | Used by `npm run db:seed` to create the single administrative account. |
| `ADMIN_PASSWORD` | Used once, by the seed. Never commit it. |
| `FRONTEND_REVALIDATE_URL`, `FRONTEND_REVALIDATE_SECRET` | See §6. |

### Required in production only

| Variable | Notes |
|----------|-------|
| `WHISH_WEBHOOK_SECRET` | The config generates a random value in development and **refuses to start** in production without one. |
| `FRONTEND_REVALIDATE_SECRET` | Same rule. |

### Optional, with working defaults

Connection pool size (`DATABASE_CONNECTION_LIMIT`, `DATABASE_POOL_TIMEOUT`),
session lifetimes, Argon2 parameters, reset-code policy, mail transport,
throttling (`THROTTLE_ENABLED`), jobs (`JOBS_ENABLED`), payment provider
(`PAYMENT_PROVIDER`), CSRF header name and value
(`CSRF_HEADER_NAME` / `CSRF_HEADER_VALUE`).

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
npx prisma generate
npx prisma migrate deploy     # applies pending migrations; never resets
npm run build
npm run start:prod            # node dist/src/main
```

`npm run start:prod` targets `dist/src/main.js`. The build root is the project
directory (the tsconfig includes `prisma/` and `test/` as well as `src/`), so the
compiled entry point sits one level deeper than a default Nest layout.

**Order matters:** migrate before starting. The application does not migrate on
boot, deliberately — a process that changes the schema while other instances are
running is a race, and one that half-applies a migration on a failed deploy is
worse.

`npx prisma migrate status` reports whether a database is up to date. It is safe
to run against production.

### A note on `.env`

The server does not read `.env` itself. It works locally because `@prisma/client`
loads it as a side effect of being imported. **Do not rely on that**: set the
variables in the environment (systemd unit, container env, orchestrator secret)
rather than shipping a `.env` file to production.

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

`scripts/db-backup.sh` and `scripts/db-restore.sh`, plus
`.github/workflows/db-backup.yaml` for a nightly run.

```bash
# A nightly dump, written to ./backups/<timestamp>.dump with a checksum manifest
BACKUP_DIR=/var/backups/gym ./scripts/db-backup.sh

# Check an archive without changing anything
./scripts/db-restore.sh --file backups/ladies_gym_20261010T020000Z.dump --verify-only

# Rehearse the restore into a disposable database
createdb ladies_gym_rehearsal
./scripts/db-restore.sh --file <dump> --target-url postgresql://…/ladies_gym_rehearsal
dropdb ladies_gym_rehearsal
```

The backup verifies its own output: `pg_restore --list` must be able to read the
archive before the script reports success, and the file is renamed out of its
`.partial` name only after that. A dump truncated by a full disk is the failure
mode that matters most, because it looks like a backup.

**The restore refuses to overwrite the database `DATABASE_URL` points at**
unless `--allow-overwrite` is passed. The check is on the connection details, not
on a name that looks like production, because `ladies_gym` is exactly what a
production database is called.

Retention: the nightly workflow keeps the ten newest archives in object storage.
A restore rehearsal has been performed against a disposable database; **no
restore has been rehearsed against a production-sized dataset, and no backup has
been restored from object storage**, because Backblaze is not configured yet.

### Before the workflow can run

The runner is on the public internet, so it needs a `BACKUP_DATABASE_URL` it can
reach. That means the database must accept a connection from outside its host,
which is a real exposure. The safer shape is to run the dump on the server and
have the runner trigger it over SSH; the workflow supports the direct-connection
form today because that is the one that needs no additional infrastructure.

Whichever is used, the account in `BACKUP_DATABASE_URL` should be a read-only
role that can connect from the runner's addresses and nothing else.

### Keeping the schedule alive

GitHub disables a repository's scheduled workflows after 60 days without a
commit. A gym's backend is exactly the kind of repository that sits untouched for
months, and a backup that silently stops is worse than no backup. The workflow's
`keepalive` job commits a one-line heartbeat whenever the newest commit is over
40 days old, which resets the clock. It needs `contents: write`; branch
protection that blocks direct pushes will need an exemption for it.

---

## 8. External blockers

These are **not** configured, and nothing in this repository pretends otherwise.

| Blocker | State |
|---------|-------|
| **Live Whish credentials** | None. `PAYMENT_PROVIDER=mock`. The Whish adapter is deliberately incomplete — see the note in the backend README. Online payments must remain fail-closed until the provider's API documentation, merchant id and webhook secret exist. |
| **Provider verification** | The mock provider returns a deterministic result. No real provider call has been made. |
| **Object-storage backups** | The workflow is written; the Backblaze bucket and secrets do not exist yet. Until they do, the nightly job **fails on purpose** rather than reporting a backup it did not store. |
| **Monitoring and alerting** | Not configured. `/health` and `/ready` are what an orchestrator would poll; nothing polls them today. |
| **Mail** | `MAIL_TRANSPORT=log`. Password-reset codes are printed, not sent. |
| **A restore drill against production data** | Not performed. |

Nothing above should be described as operational until it has been configured and
verified.
