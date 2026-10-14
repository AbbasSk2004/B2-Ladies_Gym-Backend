# Prisma Compute deployment

> **This file is background, not the procedure.** The authoritative, ordered
> procedure for a production launch is `docs/deployment.md` §10 (Production launch
> runbook), and the operator procedure for applying schema changes to a hosted
> database is §11 (Migrating a hosted database). Where this file and those two
> sections disagree, §10–§11 are correct. This file records only what the
> deployment workflow does and the one-time setup around it.

**Repository:** `AbbasSk2004/B2-Ladies_Gym-Backend`
**Project:** `b2-ladies-gym-backend` · id `oylx84p1wtsdq915hgeafuax` · workspace
`lduo6jagorlymxj35etpbphq` · region `eu-west-3`

---

## What the workflow does

`.github/workflows/prisma-deploy.yml` deploys the Prisma ORM 8 backend to Prisma
Compute. It runs on pushes to **two** branches:

| Branch | Stage | Gated |
|--------|-------|-------|
| `preview/prisma8` | preview | no — `deploy-preview` is ungated |
| `main` | production | yes — `deploy-production` carries `environment: production` |

The stage is **derived from the branch by the deploy action**: a push to the
repository's default branch (`main`) is production, and a push to any other branch
is a preview named after it. The workflow therefore passes **no `stage:` input** —
hardcoding one would silently pin every deploy, including a production one, to a
single stage the moment the trigger list changed.

Jobs:

- **verify** — lockfile integrity, contract emission, TypeScript typecheck,
  migration replay and contract verification against a throwaway PostgreSQL 17
  service container, unit tests, integration tests, the standard NestJS build and
  the Compute bundle build.
- **deploy-preview** / **deploy-production** — an OIDC-authenticated
  `prisma/cloud-deploy-action@v1` invocation with `module: compute/module.ts`,
  `build-command: npm run build:compute` and `install-command: npm ci`. OIDC means
  no long-lived repository secret.

---

## What the workflow does not do

**It never migrates a hosted database**, preview or production. The Compute
resource is declared with `rawPostgres()` in `compute/service.ts`, so Composer does
not migrate it either. Applying a schema change is a deliberate operator action —
`docs/deployment.md` §11.

The migration replay inside the `verify` job runs against an **empty container
database**. It proves the checked-in migration graph is valid; it touches no hosted
database.

---

## One-time setup

### 1. Connect the repository

```bash
npx prisma auth login
npx prisma auth whoami
npx prisma git connect
npx prisma branch list
```

`prisma git connect` registers this repository with the Prisma project, which is
what enables GitHub OIDC and lets the deploy action derive the stage from the
branch. `prisma branch list` confirms the Platform branches — the production
branch serves live traffic and must correspond to `main`.

### 2. Set environment variables, per stage

```bash
npx prisma project env add NAME=value --role production
```

Values are **write-only**: `prisma project env list` shows names and ids only,
never values, and nothing reads a value back. The full production set, with a note
per variable, is `docs/deployment.md` §10.3.

Two things have changed since this file was first written and are worth calling
out:

- `ADMIN_TOTP_SECRET`, `MAIL_TRANSPORT`, `MAIL_FROM` and `SMTP_HOST` are now
  **required in production** — the application refuses to start without them.
- `DATABASE_URL` is **not** set by hand: `rawPostgres()` supplies the platform's
  connection URL. `PAYMENT_PROVIDER` defaults to `disabled` in production.

### 3. Arm the production gate

Create the `production` GitHub Environment with **Required reviewers**, and protect
`main` with a ruleset that requires a PR and passing checks. An environment that
merely exists — including one GitHub auto-creates — has no protection rules and
gates nothing, so the production job would run unprompted.

---

## Database setup after a deploy

The first deploy of a stage does **not** create its schema; the database starts
empty. Replay the checked-in migration graph once per database, through the
**direct** connection URL:

```bash
npx prisma postgres connection create <database>   # prints the URL exactly once
npx prisma db migrate --db "$DIRECT_URL"           # replay the committed graph
npx prisma db verify  --db "$DIRECT_URL"           # exit 0 = marker and schema match
```

`db migrate` replays the on-disk graph in canonical order and writes the contract
marker. `db verify` checks that marker and the live schema against the contract:
**0** matches, **2** the check could not run, **4** drift or a marker finding.
Never substitute `db sign`, `db init` or `db update` — those are different
operations. Never copy preview users, password hashes, sessions, test members,
payments or audit history into production; approved public content comes from
`npm run content:bootstrap` instead.

Then check the service:

```bash
curl https://[service-url]/health
curl https://[service-url]/ready     # 200; 503 if the database is unreachable
```

---

## Production is a real, gated target

Production **is** configured. `main` is a trigger, `deploy-production` carries the
`production` environment as its approval gate, and the stage is derived from the
branch, so a merge to `main` deploys production once a reviewer approves the run.

The protection is the **gate**, not the absence of a trigger. With Required
reviewers unset, the production job runs without pausing. Enabling a production
deploy is a set of ordered steps — `docs/deployment.md` §10, then §11 for any
schema change.

---

## Troubleshooting

### Deployment skipped — no credential

The run reports `skipped-no-credential`. Causes: the repository is not connected
via Prisma Console, the Prisma GitHub App is not installed, the OIDC exchange
failed, or the run came from a fork. Fix:

```bash
npx prisma git connect
```

### Verification job failed

Find the step that failed in the run log, then reproduce it locally: `npm run
test:unit`, `npm run test:integration` (needs PostgreSQL), `npm run build`,
`npm run build:compute`, `npm run typecheck`. The migration-replay step needs the
container database to be up before it runs.

### Deployment job failed

Check the module path (`compute/module.ts`), that `npm run build:compute` produces
`dist-compute/server.mjs`, and that the Composer configuration in
`prisma.config.ts` is valid. A failed deploy does not take production down —
Composer converges, so the previous version keeps serving.

### The application does not start

The deployment validates its own environment at boot and refuses to start when
something required is missing, so a service that will not come up is usually a
missing or malformed variable. Check the service logs:

```bash
npx prisma service logs api --follow
```

If the process is up but requests fail against the database, verify the schema:

```bash
npx prisma db verify --db "$DIRECT_URL"
```

---

## Current state

- The workflow is committed and covers **both** branches; preview deploys are
  ungated, production deploys pause at the `production` environment once Required
  reviewers are configured.
- The repository must be connected to Prisma Console (`npx prisma git connect`)
  before either stage can deploy.
- Nothing in this file is a claim that a deploy, a migration or a production
  launch has been run. The ordered production procedure, including the database
  steps, is `docs/deployment.md` §10–§11.
