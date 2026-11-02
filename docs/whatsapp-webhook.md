# WhatsApp webhook setup

The Meta callback URL is exactly:

```text
https://api.b2-ladies-gym.com/api/whatsapp/webhook
```

Both `GET` and `POST` use this URL. The application's other routes retain their
existing `/api/v1` prefix. Only the two WhatsApp callback methods are explicitly
excluded from that prefix, so there is no `/api/api/` segment or redirect.

## Credential responsibilities

Configure these names through the existing application environment:

| Variable | Required for |
| --- | --- |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | GET callback verification. Enter the identical value in Meta's Verify Token field. |
| `META_APP_SECRET` | POST HMAC signature validation. This is the Meta application's secret, not an access token. |
| `WHATSAPP_ACCESS_TOKEN` | Future outbound WhatsApp Graph API requests. |
| `WHATSAPP_PHONE_NUMBER_ID` | Future outbound WhatsApp Graph API requests, together with the access token. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Business account integration configuration. |
| `WHATSAPP_GRAPH_API_VERSION` | Explicit Graph API version for future outbound requests. |
| `META_APP_ID` | Meta application identification. |

All slots are optional at application startup. GET needs only the verification
token; a missing access token or app secret does not prevent its handshake.
POST fails closed when `META_APP_SECRET` is absent. Secrets are redacted from the
startup configuration log. `.env.example` contains placeholders only.

Never use an outbound access token as the webhook verify token or app secret.
Never add real values to a committed file, paste them into logs, or overwrite an
existing production secret without the operator's approval.

## GET verification

Meta sends the dotted query names `hub.mode`, `hub.verify_token`, and
`hub.challenge`. The handler requires `hub.mode=subscribe`, checks the supplied
verify token securely, and returns HTTP 200 with `text/plain` and exactly the
challenge string. It does not wrap the challenge in JSON.

Incorrect tokens and malformed or incomplete verification requests are rejected
safely. A missing server verification token cannot accidentally match a request.
The expected token is never returned or logged.

The route uses the existing `@Public()` mechanism and needs no member/admin
session, JWT, cookies, or browser CSRF header. Other API protections are retained.

## POST reception and the current processing boundary

The POST route uses `@Public()` and the existing explicit machine-caller CSRF
exemption. It validates `X-Hub-Signature-256` as `sha256=` followed by a 64-character
hexadecimal HMAC. The HMAC uses `META_APP_SECRET`, SHA-256, and the exact raw HTTP
body; signature comparison is constant-time. Missing, malformed, invalid, and
body-mismatched signatures are rejected.

The existing Nest Express bootstrap already enables `rawBody: true`, and its
custom JSON/body-size middleware is preserved. Prisma Compute calls the same
bootstrap, so it uses the same raw-body and routing configuration.

Signed payloads are validated and normalized into distinct message, status, and
other supported change events with stable event keys. Message events and
delivery/read status notifications remain separate.

**The approved scope does not add durable event storage.** Valid POST events
currently return HTTP 503 until a durable, deduplicating batch acceptor is
configured through the `WHATSAPP_EVENT_ACCEPTOR` dependency. This is deliberate:
Meta must retry events that have not been safely accepted. An HTTP 200 cannot mean
that an event was merely logged or held in memory.

The default acceptor fails closed. No Redis, BullMQ, new database models, migration,
membership automation, birthday automation, payment automation, or outbound
messaging is introduced. Existing payment events, notifications, audit entries,
and scheduled-job leases are domain-specific and are not repurposed as a WhatsApp
inbox. Durable reception is a separate, approval-dependent implementation.

GET callback verification can succeed while this POST processing boundary remains
closed. Successful Verify and Save does not by itself establish production event
delivery or outbound messaging readiness.

## Local validation recorded for this change

The implementation was checked with the existing Jest framework and build paths:

| Check | Result |
| --- | --- |
| Focused WhatsApp webhook tests | PASS — 42 tests |
| Complete existing suite, `npm.cmd test -- --runInBand` | PASS — 31 suites, 534 tests |
| `npm.cmd run typecheck` | PASS |
| `npm.cmd run build` | PASS |
| `npm.cmd run build:compute` | PASS |

The HTTP tests cover the exact callback path, plain-text challenge, missing and
incorrect query parameters, absent outbound credentials, signature verification
against raw bytes, malformed payloads, and the 503 reception boundary. Local
tests use `localhost`; they do not prove that the public deployment is updated.

No schema changes, migrations, production data changes, commits, pushes, or
deployments were performed for this work.

## Production procedure

The checked-in deployment path is Prisma Compute. The current
`.github/workflows/prisma-deploy.yml` runs on pushes to `main`, verifies the
application, and then invokes `prisma/cloud-deploy-action@v1` with
`compute/module.ts` and `npm run build:compute`. Production approval depends on
Required reviewers being configured for the GitHub `production` environment.
The workflow and `rawPostgres()` binding do not migrate a hosted database.

The ordered deployment runbook is [deployment.md](deployment.md), section 10.
Its production environment mechanism is Prisma Console's production-scoped
project environment; the existing CLI form is
`npx prisma project env add NAME=value --role production`. The CLI environment
list reports names and IDs, not secret values. Prefer the Console's secure input
when supplying secrets and keep credentials out of shell history and reports.
The local `.env.production.local` file is not automatically uploaded to Compute.

An operator must separately approve the deployment and production-secret changes.
This local-only task does not authorize a GitHub commit or push. Until an approved
release ships this implementation, the public domain can continue serving an older
backend even though the local route is correct.

For a release that keeps this work off GitHub, the existing direct CLI path in
[deployment.md](deployment.md), section 9.5, can deploy the local Compute bundle
after explicit production approval:

```text
npm.cmd run build:compute
npx.cmd prisma deploy compute/module.ts
```

The module names the existing `b2-ladies-gym-backend` project; confirm the
authenticated workspace and project binding before releasing. Omitting `--stage`
targets production. This CLI path does not use the GitHub reviewer gate, so the
operator's explicit approval is required. It neither commits nor pushes code.
No database migration, baseline, seed, or content import is needed for this change.

1. Inspect the actual production environment names through the approved
   secret-management interface; platform values are write-only. Have the operator
   confirm any existing token from their secret store. Configure a real verification token
   and the Meta app secret without replacing an existing value unintentionally.
   Outbound credentials can be supplied later and do not gate GET verification.
2. Release the reviewed backend through the existing, separately approved Compute
   deployment procedure. No migration is needed for this change. Use the direct
   CLI procedure above to preserve the restriction against GitHub commits/pushes.
3. Confirm the existing custom domain routes to the updated `api` service and
   has an active certificate. The runbook's read-only domain check is
   `npx prisma service domain show api.b2-ladies-gym.com --service api`.
4. Check `/health`, `/ready`, and the existing `/api/v1/plans` endpoint, then make
   a GET request to the exact WhatsApp URL using the production verification
   token and a known challenge. Do not follow redirects. Require HTTP 200,
   `text/plain`, and an exact challenge-body match. Keep the token and request
   query out of logs and shared terminal output.
5. In Meta Developer Dashboard enter the callback URL above and the identical
   `WHATSAPP_WEBHOOK_VERIFY_TOKEN` value, then click **Verify and Save**.
6. Treat incoming event processing as pending until the durable acceptor is
   separately implemented and verified. Valid signed POST requests returning 503
   in the current scope are expected; they are not a signature bypass.

The existing rollback procedure is redeploying a previous Compute build or
`npx prisma service version rollback api`, as documented in the runbook. It is an
operator action, not something performed by this task.

## Production audit limits

At the local configuration audit, all seven Meta/WhatsApp names above were absent
from `.env`, `.env.preview.local`, and `.env.production.local`; their contents were
not printed. This does not establish the names or values configured in Prisma
Console, which were not inspected.

The read-only public HTTPS probe did not reach the domain from the sandbox
(`curl` connection failure, HTTP 000). The requested network escalation was
interrupted before a successful result. The public endpoint is therefore
**NOT YET VERIFIED**, rather than a proven route failure or a successful handshake.

| Readiness item | State |
| --- | --- |
| Local GET handshake and exact route | PASS |
| Local POST signature verification | PASS |
| Durable acceptance of incoming events | PENDING — valid events return 503 |
| Production environment configuration | UNKNOWN — platform secrets not inspected; local production file has no WhatsApp entries |
| Updated backend deployed publicly | NOT DEPLOYED BY THIS TASK |
| Public HTTPS challenge verification | NOT YET VERIFIED |
| Meta Verify and Save | NOT YET VERIFIED |

Meta's app publication and event-delivery rules are separate from callback GET
verification. Neither local test success nor an eventual successful GET handshake
should be reported as proof that production messages are being processed.

## Files changed

| File | Change |
| --- | --- |
| `src/domain/whatsapp/whatsapp.controller.ts` | Created exact GET/POST callback routes and existing public/CSRF metadata. |
| `src/domain/whatsapp/whatsapp.service.ts` | Created token handshake, raw-byte signature checks, and event validation/normalization. |
| `src/domain/whatsapp/whatsapp-events.ts` | Created future durable acceptance contract and current fail-closed implementation. |
| `src/domain/whatsapp/whatsapp.module.ts` | Created one module registration. |
| `src/app.module.ts` | Registered the WhatsApp module. |
| `src/main.ts` | Added exact callback prefix exclusions; retained existing raw-body setup. |
| `src/core/config/app-config.ts` | Added optional, independent WhatsApp credential configuration. |
| `.env.example` | Added empty configuration slots and credential-purpose guidance. |
| `src/core/errors/all-exceptions.filter.ts` | Removed query/body reflection and preserved HTTP 413 for oversized requests. |
| `src/core/auth/auth.decorators.ts` | Updated machine-caller CSRF documentation. |
| `src/domain/payments/payments.webhook.controller.ts` | Updated signed-callback documentation. |
| `test/whatsapp-webhook.int.spec.ts` | Created focused HTTP verification/security checks. |
| `test/whatsapp-config.unit.spec.ts` | Created credential dependency/redaction checks. |
| `docs/whatsapp-webhook.md` | Created implementation, verification, and production handoff notes. |
