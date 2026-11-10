# B2 Ladies Gym WhatsApp implementation report

Prepared on **2 November 2026**, using the gym's `Asia/Beirut` business calendar.

> **November 10 current execution model:** the legacy backend cron jobs,
> polling recovery, `JOBS_ENABLED` configuration and lifetime Prisma Compute
> guard were removed. The user explicitly deferred external scheduling.
> `AUTOMATION_TASKS_ENABLED` defaults to `false`; task bootstrap and due dispatch
> have manual authenticated admin entry points only. Fresh WhatsApp events and
> newly queued messages retain bounded event processing, and
> `POST /api/v1/admin/whatsapp/events/process` supplies bounded manual inbox/outbox
> recovery. Payment settlement and its subscribed membership/class effects now
> commit together; `POST /api/v1/admin/payments/:id/reconcile` checks one known
> payment rather than running a broad recovery sweep. The historical `job_locks`
> table is retained inert without a schema migration. This update supersedes the
> earlier scheduling architecture and guard descriptions below; recorded
> migration and test results remain historical evidence. See the current
> [task execution documentation](event-driven-automation.md).

The local implementation connects the existing account, membership, payment, notification and scheduling domains to one database-backed WhatsApp integration. Signed webhook events are committed before acknowledgement. Member verification uses an incoming prefilled WhatsApp message, and business-initiated messages require explicit consent, approved templates and two activation controls.

**Local implementation and verification are complete, and the reviewed migration has been applied to the production database. Application deployment and real Meta onboarding have not been performed.** The final backend regression run passed 36 suites and 616 tests. Production migration status is up to date, the schema matches the new contract, existing record counts are unchanged, and the deployed API readiness check returned HTTP 200. Messaging remains inactive until the code is deployed and the manual connection, template, consent and activation steps below are completed.

> November 4 local development update: the protected conversation read model now digests/displays Business App echoes with Cloud API messages. Contact parsing and truthful sync readiness are implemented, while directory persistence awaits a separately approved additive table. See [Coexistence technical notes](../../whatsapp-coexistence-technical-notes.md) and [development completion report](../../whatsapp-coexistence-development-completion-report.md) for the current scope and validation; older archive-only descriptions below describe the earlier implementation. No production deployment or migration was performed for this update.

> November 4 subsequent engineering completion: the approved seven-column contact directory is implemented. The worker commits reducer-based contact changes, synchronization metadata and its owned inbox processing outcome in one transaction; conversation names use active directory entries as a fallback. Local development/test migrations and the full 40-suite, 689-test backend regression passed. The same single additive migration was applied and verified on production after local validation, as directly requested by the user; existing record counts are unchanged. See [engineering completion report](../../whatsapp-coexistence-engineering-completion-report.md). No application deployment, production backfill, Meta configuration change or real account/send was performed. Earlier archive-only/approval-pending sections below are historical.

## 1. Production environment-variable checklist

Add or verify these values in the **existing Prisma Compute project's Production environment in Prisma Console**. The local `.env.production.local` file is a local operator credential source; it is not automatically uploaded to Compute. Keep existing unrelated application settings and production secrets intact.

### Callback GET verification

| Variable                        | Purpose                                                                  | Required when                | Secret? | Where to obtain it                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------ | ---------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Matches Meta's verification request and returns its plain-text challenge | Configuring GET verification | Yes     | Generate a strong random operator-managed value; enter the identical value in Meta's Verify Token field and Prisma Console |

### POST signature validation

| Variable          | Purpose                                                                                                               | Required when                                          | Secret? | Where to obtain it                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------- | ---------------------------------------------------------------------- |
| `META_APP_SECRET` | Validates `X-Hub-Signature-256` against the exact raw body; also authenticates backend code exchange/token inspection | Accepting POST webhooks and completing Embedded Signup | Yes     | Meta App Dashboard for Skaiki Development; use the existing app secret |

### Embedded Signup and encrypted connection

| Variable                             | Purpose                                                                     | Required when                                          | Secret? | Where to obtain it                                                                                                                                   |
| ------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `META_APP_ID`                        | Identifies the existing Meta application                                    | Admin connection and backend exchange                  | No      | Existing application: `1692665032870060`                                                                                                             |
| `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` | Selects the existing WhatsApp Embedded Signup configuration                 | Admin connection                                       | No      | Existing configuration: `1413417447199931`; confirm its current version and Coexistence settings in Meta                                             |
| `WHATSAPP_GRAPH_API_VERSION`         | Pins SDK initialization and Graph requests to the supported API version     | Embedded Signup, synchronization and outbound requests | No      | Configure `v26.0` for this implementation; validate support in Meta before activation                                                                |
| `WHATSAPP_TOKEN_ENCRYPTION_KEY`      | Encrypts the dynamically obtained connection token at rest with AES-256-GCM | Persisting or reading the connected token              | Yes     | Generate **32 cryptographically random bytes**, encode as base64, and store a secure backup; this is an application-managed secret, not a Meta token |

The frontend obtains the public App ID, configuration ID and Graph version through the authenticated admin status endpoint. **No new `NEXT_PUBLIC_*` variables are required.** The frontend never receives the App Secret, connection token or encryption key.

### Outbound connection credentials

The new authoritative connection is stored in `whatsapp_connections` after backend verification of Embedded Signup. Its token is encrypted; WABA ID, Phone Number ID and expiry come from the completed connection procedure. They are not copied blindly from previously displayed unverified assets.

| Variable                       | Purpose                            | Required when                                                                           | Secret? | Where to obtain it                                                                                           |
| ------------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `WHATSAPP_ACCESS_TOKEN`        | Retained legacy configuration slot | **Not required for the new connection flow**; it cannot bypass verified Embedded Signup | Yes     | Existing operator secret store, if already configured; do not replace it for this implementation             |
| `WHATSAPP_PHONE_NUMBER_ID`     | Retained legacy configuration slot | **Not required for the new connection flow**                                            | No      | Existing Meta configuration, if retained; authoritative ID is verified during real onboarding                |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Retained legacy configuration slot | **Not required for the new connection flow**                                            | No      | Existing Meta configuration, if retained; authoritative Messaging/WABA ID is verified during real onboarding |

These compatibility slots remain accepted by configuration validation. The outbound service reads the verified, encrypted database connection instead of treating these slots as proof of Coexistence.

### Member verification and business-message automations

| Variable                                   | Purpose                                                                          | Required when                                                                  | Secret? | Where to obtain it                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------- |
| `WHATSAPP_SIGNUP_VERIFICATION_ENABLED`     | Enables the prefilled-message signup verification flow                           | After the connection, durable webhook and workers are deployed and operational | No      | Operator feature flag; **initially `false`**                                                |
| `WHATSAPP_AUTOMATIONS_ENABLED`             | Global ceiling for birthday/expiry automation; admin activation is also required | After all activation prerequisites pass                                        | No      | Operator feature flag; **initially `false`**                                                |
| `WHATSAPP_BIRTHDAY_TEMPLATE_NAME`          | Exact approved birthday template name                                            | Birthday automation                                                            | No      | Approved template in the connected WABA's WhatsApp Manager; no invented/default name        |
| `WHATSAPP_MEMBERSHIP_EXPIRY_TEMPLATE_NAME` | Exact approved expiry reminder template name                                     | Expiry automation                                                              | No      | Approved template in the connected WABA's WhatsApp Manager; no invented/default name        |
| `WHATSAPP_TEMPLATE_LANGUAGE`               | Exact approved template language code                                            | Template delivery                                                              | No      | The configured language of both approved templates in Meta                                  |
| `AUTOMATION_TASKS_ENABLED`                 | Enables creation and explicit manual processing of future business tasks         | Controlled manual task bootstrap/dispatch; future automatic execution is deferred | No    | Operator feature flag; defaults to `false`; it does not install or activate a wake-up trigger |

The existing `NODE_ENV=production` setting is also necessary for actual outbound delivery: the messaging worker refuses to send from development or test. Retain the established `API_URL`, database, CORS, cookies, authentication and payment settings. Those settings are not replaced by this integration.

`JOBS_ENABLED` is obsolete and is no longer read by the application. There is
no scheduled inbox/outbox sweep. The protected manual
`POST /api/v1/admin/whatsapp/events/process` accepts optional `inboxLimit`
(1-50, default 20) and `outboxLimit` (1-20, default 3), with a 15-second budget
for each stage. Retries remain durable in the existing inbox/outbox and can be
processed on a later event or through this explicit operation. Automatic
birthday/reminder execution remains deferred even if message feature flags are
enabled.

Template BODY parameters must match the approved definition:

| Message           | BODY parameter order                                                       |
| ----------------- | -------------------------------------------------------------------------- |
| Birthday          | `{{1}}` = current first name                                               |
| Membership expiry | `{{1}}` = current first name; `{{2}}` = Beirut expiry date as `YYYY-MM-DD` |

The service supports these text BODY parameters, static text headers and buttons without dynamic substitutions. It rejects incompatible media/dynamic-header/button parameter requirements instead of constructing an invalid message. Template approval, language, components and category are retrieved from Meta. The implementation does not invent a Utility or Marketing category or presume approval.

## 2. Database migration report

### Authoritative Prisma workflow

This backend uses the installed Prisma 8 release-candidate **contract workflow**. `prisma/contract.prisma` is the runtime schema source, and the CLI emits `contract.json` and `contract.d.ts`. The legacy `schema.prisma` is not used as a substitute for the active migration workflow.

The migration is versioned at:

`migrations/app/20261102T1218_whatsapp_coexistence_inbox/`

| Item                     | Recorded value                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Migration name           | `20261102T1218_whatsapp_coexistence_inbox`                                                                                      |
| Start contract hash      | `086e080b8c774514bfa32dc85dbf48b05350fd61418037d77b711887c3d21ca7`                                                              |
| Target contract hash     | `6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c`                                                              |
| Migration hash           | `84bac7edf840326871418c1dad1fa6615f6c6908d9462882ecfe7fd158fd7c55`                                                              |
| Reviewed operation count | 20 additive operations                                                                                                          |
| Existing-table change    | Nullable `members.whatsapp_consent` JSONB column                                                                                |
| Destructive operations   | None in the reviewed migration                                                                                                  |
| Workflow                 | Contract emit, versioned migration plan, reviewed operations/SQL, existing database migration procedure and schema verification |

No `db push`, reset, seed, content import, membership rewrite, enum replacement or table drop is part of this migration.

### Models, tables and indexes

| Contract model / table                                | Responsibility                                                                                           | Durable constraints and indexes                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PendingSignups` / `pending_signups`                  | Temporary prepared signup, hashed reference/poll capability, expiry, consumption and session-claim state | Primary key; unique reference hash; unique poll hash; expiry index; nullable completed-user foreign key            |
| `WhatsAppConnections` / `whatsapp_connections`        | One verified Coexistence connection, encrypted token, expiry, admin activation and sync progress         | Primary key; singleton check restricting ID to `primary`                                                           |
| `WhatsAppSignupAttempts` / `whatsapp_signup_attempts` | Short-lived admin-owned onboarding attempt and duplicate-callback state                                  | Primary key; expiry index; admin-user foreign key                                                                  |
| `WhatsAppInbox` / `whatsapp_inbox`                    | Immutable accepted event payload, routing identity, claims, retries, processing outcome and timestamps   | Primary key; unique event key; pending-work index; account/phone/received-time index                               |
| `WhatsAppOutbox` / `whatsapp_outbox`                  | Durable outbound identity, recipient snapshot, template/data, claims, attempts, delivery reconciliation  | Primary key; unique deduplication key; pending-work index; Meta message ID index; member/subscription foreign keys |
| Existing `Members` / `members`                        | Separately chosen birthday and expiry preferences, bound to the phone at opt-in                          | Nullable JSONB column; no implicit opt-in for existing members                                                     |

There is no new conversation/contact directory or duplicate portal notification feed. Five new tables cover distinct persistence responsibilities; the existing portal `notifications` table remains the structured member feed and is not repurposed as a transport attempt ledger.

### Local migration and data verification

The development connection was verified as `localhost:5433/ladies_gym`; the disposable test database was separately verified as `localhost:5433/ladies_gym_test`. Credentials were not printed.

| Local check                                         | Result                                          |
| --------------------------------------------------- | ----------------------------------------------- |
| Development migration                               | **PASS** — reviewed versioned migration applied |
| Development `prisma db verify`                      | **PASS**                                        |
| Test database migration                             | **PASS** — same reviewed schema applied         |
| Test `prisma db verify`                             | **PASS**                                        |
| Existing development record counts                  | **Unchanged**, as shown below                   |
| Relevant automation/inbox/signup integration checks | **PASS**, documented in sections 3 and 9        |
| Final complete backend regression                   | **PASS — 36 suites, 616 tests**                 |

| Existing development table | Rows before and after migration |
| -------------------------- | ------------------------------: |
| `users`                    |                               5 |
| `members`                  |                               4 |
| `subscriptions`            |                               4 |
| `payments`                 |                               4 |
| `attendance`               |                              11 |
| `notifications`            |                               5 |
| `audit_log`                |                             282 |

Integration fixtures run only against the separate disposable test database. Its intentional test cleanup does not truncate development or production records.

### Production preflight and migration

**Production migration status: APPLIED AND VERIFIED on 2 November 2026 at 15:19 Asia/Beirut (13:19 UTC).** The connection came exclusively from `backend/.env.production.local`.

| Production condition                                                            | Status                                                                                                                                               |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact existing Prisma Compute project/database confirmed                        | PASS: project `proj_oylx84p1wtsdq915hgeafuax`, production branch `main`, database `db_v1exbntc0hlkg8d8mz1utexr`                                      |
| Production migration history inspected and compatible                           | PASS: previous contract matched the migration's start contract                                                                                       |
| No production schema drift                                                      | PASS: previous contract schema and marker verified before DDL                                                                                        |
| Intended migration not already applied                                          | PASS: exactly one intended migration was pending                                                                                                     |
| Recent adequate backup/snapshot confirmed through documented platform procedure | PASS: fresh custom-format `pg_dump` archive, verified using `pg_restore --list`; platform lists no automatic backups                                 |
| Deployed version checked for backward compatibility                             | PASS: live version `cpv_vlelwebhog640vulk6m6246g`, created 2 November 2026; old committed Prisma runtime successfully read the migrated local schema |
| All required local regression/type/build/lint gates passed                      | PASS: 36 suites / 616 tests, application and Compute types/builds, full ESLint                                                                       |
| Same reviewed migration applied to production                                   | PASS: one migration, 20 additive operations                                                                                                          |
| Post-migration production status/schema/read-only health checks                 | PASS: up to date, new schema matches contract, HTTP 200 readiness                                                                                    |

The reviewed schema change is additive: old application code can continue using its original tables and columns. Adding a nullable member preference and independent new tables does not require the old deployment to use the new integration. This structural assessment does not replace checking the actual deployed version and production migration history.

The verified backup is retained outside Git at `backend/.member-backups/whatsapp-20261102/production-before-whatsapp.dump` (198,822 bytes; SHA-256 `f50fa7a44f0df3cc2b27d7878eef784f34445c864a3ddb6f2ffe61f9301725cd`). Its verification and sanitized migration evidence are retained alongside it in `report.json`. Existing production counts stayed unchanged: 3 users, 2 members, 0 subscriptions/payments/attendance/notifications, and 62 audit rows. No seeds, resets, content imports or unrelated data changes ran. Application deployment remains a separate action requiring the user's instruction.

## 3. Automation and identity verification report

All provider interactions exercised by tests use mocks. **No real WhatsApp message was sent.** The following cases are backed by executed tests rather than an assumed code path.

| Scenario                                                                                  | Implemented result                                                                                                               | Executed evidence                           |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Correct member sends a valid prefilled reference                                          | Existing account creation completes once after inbox processing                                                                  | `whatsapp-inbox-signup.int.spec.ts`         |
| Signup starts but no verification message arrives                                         | Pending record only; no user, credential or session is created                                                                   | Same integration suite                      |
| Birthday is omitted                                                                       | Signup and existing account creation still succeed; birthday remains null                                                        | Same integration suite                      |
| Sender differs from the registered normalized phone                                       | No account verification, regardless of WhatsApp profile name                                                                     | Same integration suite                      |
| Reference is invalid, expired or consumed                                                 | No new account/verification                                                                                                      | Same integration suite                      |
| Duplicate webhook or concurrent messages carry the same reference                         | One account, one member, one credential and one durable reply                                                                    | Same integration suite                      |
| Reply persistence fails during verification                                               | Account/reference/reply transaction rolls back; inbox remains retryable; later retry completes once                              | Same integration suite                      |
| Portal polls after verification                                                           | Existing member session cookie is issued once                                                                                    | Same integration suite                      |
| Session persistence fails while claiming a verified signup                                | Session creation and claim roll back together; a later poll can retry and creates one session                                    | Same integration suite                      |
| Signup is verified before its reference deadline, but browser polling is slightly delayed | Session can be claimed during the additional 15-minute browser grace period; expired references still cannot verify a new signup | Same integration suite                      |
| Historical or staff-echo message contains a reference                                     | Archived without verifying a signup                                                                                              | Same integration suite                      |
| Correct-looking message arrives on a different WABA                                       | Stored and ignored for gym identity changes                                                                                      | Same integration suite                      |
| Signed batch insert fails after its first event                                           | Entire transaction rolls back; webhook returns HTTP 503                                                                          | Same integration suite                      |
| Mixed webhook contains messages, statuses and Coexistence changes                         | All normalized events are durably accepted once                                                                                  | Same integration suite                      |
| Member has today's birthday and correct consent                                           | Selected, deduplicated and sent through an approved template in mocked outbound tests                                            | Automation and messaging suites             |
| Birthday is absent, invalid, on another date, or recipient unavailable                    | Skipped                                                                                                                          | Automation unit/database suites             |
| Birthday notification was already queued/sent                                             | Annual key prevents another outbound row/send                                                                                    | Messaging integration suite                 |
| Membership expires on today + 3 Beirut calendar days without confirmed renewal            | Reminder selected and delivered through the mocked provider                                                                      | Automation and messaging integration suites |
| A confirmed consecutive renewal exists                                                    | Reminder suppressed                                                                                                              | Automation database suite                   |
| Renewal or consent changes after queueing, before sending                                 | Send-time eligibility check suppresses delivery                                                                                  | Messaging integration suite                 |
| Future payment is pending cash, failed, cancelled or refunded                             | Does not qualify as confirmed renewal                                                                                            | Automation unit/database suites             |
| Repeated/concurrent outbound processing occurs                                            | Unique key and atomic claim prevent duplicate provider submissions                                                               | Messaging integration suite                 |
| Provider response is ambiguous or worker dies after submission                            | Delivery becomes `UNKNOWN`; no automatic resend                                                                                  | Messaging integration suite                 |

## 4. Historical initial audit and reused architecture

The workspace contained two existing repositories: a NestJS 11 backend and a Next.js 16 frontend. Both had unfinished local WhatsApp changes. Those changes were inspected and extended within the existing architecture; no commit, push or automatic deployment was performed.

The backend already had the exact WhatsApp callback controller, public-route metadata, raw-body HMAC verification, an injectable event-acceptance boundary, centralized environment validation, Prisma 8 contract persistence, member account creation, normalized identities, payment-driven membership activation, portal notifications and durable job leases. The prior default event acceptor deliberately rejected valid POST deliveries with HTTP 503 because it had no durable storage.

The implementation reuses:

- `WhatsAppWebhookController` and `WhatsAppWebhookService` for the existing callback contract and signature checks.
- `WHATSAPP_EVENT_ACCEPTOR` for the new durable inbox instead of adding a duplicate callback.
- `MemberAccountsService` for identity normalization, uniqueness, password preparation and account/member/credential/audit creation.
- `IdentityService` and `SessionService` for signup completion, profile preferences and existing member session cookies.
- The existing membership activation rules, snapshotted plan period and payment approval logic when deciding whether renewal is confirmed.
- At the time of the original implementation: `MembershipJobs`, `@nestjs/schedule`, `PrismaService` and `job_locks` leases for scheduled work. The jobs, schedule dependency and lease runtime users were removed on November 10; the database table is retained inert.
- Existing admin guards, CSRF protection, request validation, API proxy/client conventions, admin primitives and portal copy/localization.

No Redis, BullMQ, microservice, additional cron library, parallel verification domain, replacement membership lifecycle or duplicate notification controller was introduced. WhatsApp infrastructure owns transport persistence; the membership helper owns gym eligibility decisions. The helper is independent of the Nest module graph, avoiding a circular membership/WhatsApp dependency.

## 5. Member verification and consent

With `WHATSAPP_SIGNUP_VERIFICATION_ENABLED=false`, the existing immediate signup behavior is preserved. Enable the flag only once the real connection, durable callback and workers are operational.

When enabled:

1. `POST /api/v1/auth/signup` runs the existing member preparation/identity checks and persists a pending signup instead of immediately creating a session.
2. It generates a **96-bit unpredictable reference**, rendered as `GYM-VERIFY-` plus 24 hexadecimal characters, and a separate **256-bit polling capability**. Only their SHA-256 hashes are stored.
3. The record expires after **15 minutes**. Its prepared data contains the already-hashed password; a raw password is not persisted.
4. The portal presents a WhatsApp button whose `wa.me` URL contains the reference. The member opens WhatsApp and manually presses **Send**.
5. The signed, live `messages` webhook is stored. Processing is scoped to the connected WABA/Phone Number ID, reads the actual message `from`, normalizes it and matches the exact pending phone/reference.
6. A row lock serializes concurrent consumption. Account/member/credential creation, reference consumption, prepared-data clearing and the durable confirmation-reply insert commit in **one transaction**. No provider HTTP request runs inside it.
7. The portal polls `POST /api/v1/auth/signup/verification`; its polling capability can claim the existing member session once. Existing `SessionService` persistence and the claim marker commit in the same transaction, so a database failure does not permanently consume the browser's claim. Further completed claims cannot issue another session through that reference. A signup verified before its reference deadline has an additional **15-minute browser claim grace period** after reference expiry; the one-time verification reference itself still expires after its original 15 minutes.

No WhatsApp profile name proves identity. Invalid, mismatched, expired or consumed references cannot create another account. History, contacts, mobile-app echoes and another WABA never enter the verification path. The member does not type a received OTP into the portal.

The confirmation reply is customer-initiated service messaging. It is sent only while the incoming message is within the 24-hour Cloud API customer service window; a delayed reply is suppressed after that window closes.

Birthday remains optional profile information. Signup does not require it, and verification does not use it as a credential.

`GET/POST /api/v1/me/whatsapp-preferences` expose two separate choices: `birthday` and `membershipExpiry`. Existing and new members default to no consent. The stored preference captures the normalized phone and time of the choice. A phone change makes the old consent ineligible until the member opts in again. Verification messages do not silently grant permission for business-initiated notifications, and the integration adds no generic marketing opt-in.

## 6. Durable inbox and Coexistence synchronization

The public callback remains exactly:

```text
GET  https://api.b2-ladies-gym.com/api/whatsapp/webhook
POST https://api.b2-ladies-gym.com/api/whatsapp/webhook
```

Other API routes retain `/api/v1`. The two callback methods are specifically excluded from that prefix; there is no new `/api/v1/whatsapp/webhook`, duplicate prefix or redirect requirement.

GET validates the Meta verification token and returns the challenge as plain text. POST requires the complete `sha256=<64 hex characters>` header, computes HMAC-SHA256 over the exact raw body with `META_APP_SECRET`, and compares securely. Missing, malformed, mismatched or invalid signatures fail closed.

The exact webhook path has a bounded **16 MB** JSON parser that preserves the signed raw bytes for large Coexistence history batches. Browser APIs retain the existing **512 KB** limit. Signed batches larger than 512 KB are accepted durably; requests beyond the webhook limit are rejected before reaching the handler. Both boundaries were covered by the integration checks.

The signed envelope is validated and normalized before database insertion. One transaction commits **all normalized supported events** before HTTP 200. Persistence failures return retryable HTTP 503. No successful acknowledgement depends on an in-memory map or log entry.

| Event                                          | Handling                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `messages` containing incoming member messages | Stable per-message identity; only current scoped live text messages can reach verification                                        |
| Statuses contained in `messages`               | Separate identities for message/state/timestamp; reconcile delivery and read state without downgrading read/delivered information |
| `account_update`                               | Retained account event; recognized removal/offboarding states disable connection/automation                                       |
| `history`                                      | Durable immutable batch archive and monotonic synchronization progress; never verification                                        |
| `smb_app_state_sync`                           | Durable contact synchronization/update archive and progress; never verification                                                   |
| `smb_message_echoes`                           | Durable staff/mobile-app message archive; never treated as a member's verification action                                         |
| Other existing signed change fields            | Safely retained by the event-acceptance boundary                                                                                  |

Incoming message identity uses WABA, phone and Meta message ID. Status identity additionally includes state and timestamp. Change batches use deterministic canonical payload identity. Unique constraints make repeated deliveries harmless, including JSON object key-order changes. Claims use atomic database updates and `FOR UPDATE SKIP LOCKED`; interrupted processing can recover after its lease expires. Processing failures store a fixed redacted diagnostic and retry with backoff, with a bounded attempt count.

After verified onboarding, the backend explicitly subscribes the WABA to the app and verifies that subscription. App-level webhook configuration alone is insufficient.

The connection procedure initiates contact synchronization and, only when the owner chose to share it, history synchronization through the verified Phone Number ID's `smb_app_data` endpoint. Durable webhook readiness is required before these requests. The initial synchronization window is tracked from the original connection time and enforced as **24 hours**. Token renewal preserves that original synchronization timeline instead of pretending that it extends Meta's deadline.

Sync request status distinguishes requested, receiving, completed/declined, explicitly rejected and unknown outcomes. Repeated accepted requests do not blindly start another import. History refusal, including Meta's history-sharing-denied event, is preserved. Batch progress and phase/chunk tracking advance monotonically; repeated batches cannot overwrite a newer progress value.

This implementation stores the incoming history, contact changes and echoes in the durable inbox. **It does not add a customer chat UI or materialized conversation/contact directory.** Consequently it does not overwrite a newer live conversation with historical data or create a second conversation record. The protected admin page exposes connection/synchronization status, not synchronized contact/message payloads to an unprotected interface.

Contact events without an authoritative completion/progress marker establish that data is **RECEIVING**. Receipt of an ordinary contact update is not proof that the entire directory import is complete. Verify actual Meta completion behavior during authorized onboarding before describing contact synchronization as complete.

## 7. Birthday and expiry business logic

This section records the original November 2 eligibility implementation. Its
daily job and legacy queue-creation paths were removed on November 10. Current
event-created tasks store intended birthday/reminder occurrences at **08:00
Asia/Beirut**, with no automatic execution while external scheduling is
deferred. The current purchased-period, recurrence and cancellation rules are
documented in [event-driven-automation.md](event-driven-automation.md).

### Birthday greeting

The original daily membership reminder job at **09:00 `Asia/Beirut`** also queued birthdays; that job has been removed. Its eligibility logic evaluated the local calendar date using `Temporal`, including Beirut daylight-saving boundaries, and selected non-archived members with active member accounts, a matching birthday, a valid phone and birthday consent bound to that phone. Membership status was not a birthday eligibility requirement and remains unnecessary for current birthday tasks.

For a February 29 birthday, the policy is February 29 in leap years and **March 1 in non-leap years**. Missing or invalid dates and invalid/unavailable recipients are skipped.

`birthday:{memberId}:{year}` was the original annual outbound deduplication key and is still recognized as legacy delivery history. Current task keys also distinguish a changed future birthday's month/day; see the task documentation. The unique constraint and atomic outbound claim prevent repeat sends. Before delivery the service rechecks today's date, the queued year, the current member status, consent and phone. A delayed birthday or changed phone is suppressed.

### Expiry reminder and exact renewal query

WhatsApp expiry reminders are independent of the existing portal feed's five-day warning. The WhatsApp selection uses **exactly three calendar days** before expiry, not 72 elapsed UTC hours or every subscription within a three-day range.

The following is the implemented query shape, with bound parameters shown symbolically for readability. The source also adds an exact subscription/expiry filter when rechecking a queued notification:

```sql
SELECT s.id AS "subscriptionId", s.member_id AS "memberId",
       u.first_name AS "firstName", u.phone_normalized AS phone,
       s.ends_at::text AS "expectedExpiry",
       (s.ends_at AT TIME ZONE :gym_timezone)::date::text AS "expiryDate"
FROM subscriptions s
JOIN members m ON m.id = s.member_id
JOIN users u ON u.id = m.user_id
WHERE s.status = 'ACTIVE'
  AND s.starts_at <= :now::timestamptz
  AND s.ends_at > :now::timestamptz
  AND (s.ends_at AT TIME ZONE :gym_timezone)::date = :today_plus_three::date
  AND m.archived_at IS NULL
  AND u.status = 'ACTIVE'
  AND u.role = 'MEMBER'
  AND (m.whatsapp_consent->>'membershipExpiry') = 'true'
  AND (m.whatsapp_consent->>'phone') = u.phone_normalized
  AND NOT EXISTS (
    SELECT 1
    FROM subscriptions renewal
    WHERE renewal.id <> s.id
      AND renewal.member_id = s.member_id
      AND renewal.status = 'ACTIVE'
      AND renewal.approved_at IS NOT NULL
      AND renewal.starts_at IS NOT NULL
      AND renewal.ends_at > renewal.starts_at
      AND renewal.ends_at > s.ends_at
      AND (
        renewal.starts_at = s.ends_at
        OR (
          renewal.plan_id = s.plan_id
          AND renewal.is_renewal
          AND GREATEST(
            renewal.starts_at,
            renewal.ends_at - make_interval(
              secs => renewal.duration_days_at_purchase * 86400
            )
          ) = s.ends_at
        )
      )
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.subscription_id = renewal.id
          AND p.member_id = s.member_id
          AND p.purpose = 'MEMBERSHIP'
          AND p.status = 'PAID'
          AND p.paid_at IS NOT NULL
      )
  )
ORDER BY s.id;
```

`:gym_timezone` is `Asia/Beirut`; `:today_plus_three` is derived by adding three **calendar days** to Beirut's local date. Recipient normalization is checked after selection as well.

The existing subscription lifecycle explains the two consecutive-period conditions:

- A deliberately scheduled different-plan `AFTER_CURRENT` membership starts exactly at the current period's end.
- A same-plan renewal carries its remaining access start forward into the replacement row. The raw `starts_at` can therefore be older than the purchased renewal cycle. Existing `paidPeriodStart` semantics derive that cycle from the frozen purchase duration, and the query uses that same definition.

| Renewal/payment condition                                                                                       | Suppresses reminder? |
| --------------------------------------------------------------------------------------------------------------- | -------------------- |
| `ACTIVE`, approved, genuinely consecutive, exact member/subscription `MEMBERSHIP` payment `PAID` with `paid_at` | Yes                  |
| `PENDING_PAYMENT` or `PENDING_APPROVAL` subscription                                                            | No                   |
| Pending cash awaiting settlement/approval, including `PENDING_CASH`                                             | No                   |
| `REQUIRED`, `PENDING`, `FAILED`, `CANCELLED`, `REFUND_PENDING` or `REFUNDED` payment                            | No                   |
| `EXPIRED` or `CANCELLED` renewal subscription                                                                   | No                   |
| Another member's subscription or payment                                                                        | No                   |
| Unrelated overlapping plan or future period separated by a gap                                                  | No                   |

Approving a same-plan renewal already marks the original `EXPIRED` and moves its carried-forward access into the new `ACTIVE` row. The reminder addresses the currently usable active row; it does not remind about a superseded original. If that replacement is later cancelled/refunded, the existing domain does not reactivate the old row, and this integration does not invent a membership mutation to do so.

The key `membership-expiry:{subscriptionId}:3-days` identifies the expiring period. The queued expected expiry and recipient are snapshots. Immediately before submission, the service repeats the eligibility query for that exact subscription and expiry and compares its phone to the captured recipient. A confirmed renewal, changed expiry, opt-out, archival/suspension or phone change suppresses the queued reminder. Sending never cancels, renews or changes the membership itself.

## 8. Embedded Signup, token handling and outbound delivery

The protected admin page is `/admin/whatsapp`. Its API is under `/api/v1/admin/whatsapp`, protected by the existing ADMIN audience, role, session and CSRF infrastructure.

The frontend safely loads the Facebook SDK, starts an admin-owned short-lived backend attempt, launches Coexistence with `featureType: "whatsapp_business_app_onboarding"`, and collects the authorization code plus trusted session event. It handles cancellation, errors and duplicate callbacks. It only accepts the Coexistence completion event `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` from allowlisted Meta origins; generic standard `FINISH` does not establish this connection.

**Embedded Signup v4 and `sessionInfoVersion: "3"` are different settings.** The existing configuration ID must be confirmed/upgraded to the currently supported Embedded Signup v4 in Meta. The frontend's `sessionInfoVersion: "3"` selects the SDK session-logging format; changing it to `"4"` is not a migration to Embedded Signup v4. Official Meta documentation states that Embedded Signup v2/v3 were deprecated on 15 October 2026.

Backend completion exchanges the authorization code and inspects the resulting token. It verifies application identity, required permissions, system-user type when reported, and a future token/data-access expiration. It retrieves the actual WABA phone assets and requires both `is_on_biz_app=true` and `platform_type=CLOUD_API` before accepting Coexistence. It then subscribes and verifies the app on the correct WABA.

The original assets supplied in the request are reference information only: App ID `1692665032870060`, Business Portfolio ID `2328327294634305`, configuration ID `1413417447199931`, and previously displayed WhatsApp assets. **No real completed onboarding has yet confirmed authoritative production WABA/Phone Number IDs.** The business portfolio ID and returned Messaging/WABA ID are distinct assets.

The connection token is AES-256-GCM encrypted with a random nonce and WABA/phone identity as authenticated context. The database stores ciphertext, expiry and connection metadata. Browser responses and provider error diagnostics do not expose credentials. A connection attempt cannot replace a different valid account, and interrupted/duplicate completion is handled through the admin attempt record.

The configured token is expected to last approximately **60 days**, but the code trusts verified provider expiration rather than inventing a refresh mechanism or hard-coding a guaranteed duration. There is no assumed refresh token. The admin page shows the expiry and provides reconnection; renewing the same account preserves its original synchronization timeline and resets admin automation activation to disabled. Keep the original encryption key securely backed up; arbitrary key replacement makes existing ciphertext unreadable unless it is deliberately re-encrypted or the account is reconnected.

No `/register`, `/deregister`, API-only number migration, WhatsApp Business App disconnection or account deletion is performed. Real Embedded Signup remains a manual authorized step; Meta's own Coexistence account/device/feature changes must be reviewed in its current onboarding documentation.

The durable outbound worker makes one atomically claimed submission at a time. It checks current credentials, global/admin flags, current member eligibility and the approved template definition. It uses the current first name/expiry instead of stale queued wording. Non-template text is restricted to the member-initiated verification reply's customer service window.

| Outcome                                                                                                    | Persistence/retry policy                                                    |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Provider returns a successful Meta message ID                                                              | Store `SENT`, Meta ID and send time; delivery/read webhooks reconcile later |
| Explicit safe rate limit                                                                                   | Bounded retry with backoff and applicable Retry-After                       |
| Permanent provider rejection or exhausted safe attempts                                                    | `FAILED` with redacted diagnostic                                           |
| Missing/incompatible approved template                                                                     | `BLOCKED`; do not send                                                      |
| Eligibility, consent or birthday/reminder date no longer valid                                             | `SUPPRESSED`; do not send                                                   |
| Timeout, ambiguous POST result, interrupted submitted worker or database failure after possible submission | `UNKNOWN`; no automatic resend                                              |

Signed delivery/read events can reconcile an `UNKNOWN` submission through the Meta message ID or `biz_opaque_callback_data`. **An unresolved `UNKNOWN` outcome requires operator reconciliation before any deliberate resend.** This avoids promising impossible exactly-once delivery across an ambiguous external HTTP submission. There is no new general-purpose operator resend UI in this scope.

`BLOCKED`, `SUPPRESSED` and `UNKNOWN` rows are excluded from automatic worker claims. Correcting a template or toggling activation does not automatically retry an already blocked row; any deliberate recovery requires operator review of its eligibility and delivery evidence.

## 9. Historical executed tests and build checks

These results record the original implementation before the November 10
legacy-job cleanup. They preserve verification evidence; references to the
former runtime guard or scheduled-job test setup are superseded.

| Check                                                        | Recorded result                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Automation business eligibility unit suite                   | **PASS — 24 tests**                                                                                           |
| Automation database eligibility suite                        | **PASS — 14 tests**                                                                                           |
| Durable inbox/signup HTTP + database suite                   | **PASS — 12 tests**, including atomic reply failure recovery, atomic session-claim recovery and browser grace |
| Messaging unit suite                                         | **PASS — 11 tests** in the recorded targeted run                                                              |
| Messaging integration suite                                  | **PASS — 19 tests** in the recorded targeted run                                                              |
| Existing attendance-time and subscription-period unit suites | **PASS — 12 tests**                                                                                           |
| Complete backend regression suite                            | **PASS: 36 suites, 616 tests**                                                                                |
| Backend TypeScript checking, including Compute configuration | **PASS: final application and Compute checks**                                                                |
| Standard backend build                                       | **PASS: final Nest build**                                                                                    |
| Prisma Compute bundle build                                  | **PASS: recorded original bundle included the then-supported guard; lifetime guard removed November 10**      |
| Full backend ESLint                                          | **PASS: zero errors**, after adding the missing ESLint 9 flat config and seven small baseline cleanups        |
| Relevant new WhatsApp source/test formatting                 | **PASS: targeted Prettier checks**                                                                            |
| Frontend type checking, lint, unit suite and build           | **PASS: 66 unit tests, type checking and Next build; zero lint errors and four existing unrelated warnings**  |

The backend previously had an ESLint script but no usable ESLint configuration. The added flat config enables the standard ESLint/typescript-eslint recommended rules, preserves underscore-prefixed intentional unused arguments, and narrowly permits the existing `node:crypto` CommonJS load required by the password/Compute implementation. Tiny baseline cleanups remove an unused import, clarify two computed-property expressions and replace three test `any` annotations plus an unused test variable. They do not weaken tests.

A full default Prettier audit found 149 legacy source/test files needing formatting. Unrelated files were not mass-rewritten; final formatting validation is scoped to the changed implementation. That baseline result must not be described as a clean full-repository formatting check.

The frontend build completed successfully while the local backend was stopped. It emitted content-fetch errors for `localhost:3001`, so this result establishes a successful build rather than live content or visual verification. The four lint warnings are pre-existing and unrelated to WhatsApp.

An original mixed-batch test race was traced to `.env` enabling jobs: a minute
cron could claim test events during a manually invoked worker. That runtime and
its job configuration were removed on November 10, so disabling scheduled jobs
is no longer a test prerequisite. The recorded targeted verification cleaned
its fixtures and temporary listeners and left no frontend/backend server
running.

## 10. Historical source files and responsibilities

Paths in this section are relative to the backend or frontend repository and
record the original implementation. Removed job files and their earlier
responsibilities are marked below; use the current source for present module
wiring. Existing work was extended; the table does not claim that pre-existing
implementations were created from scratch.

### Backend shared foundation and schema

| File                                                                                      | Responsibility                                                                                           |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `.env.example`                                                                            | Exact configuration names, safe disabled defaults and template parameter documentation                   |
| `src/main.ts`                                                                             | Bounded 16 MB raw webhook parser, 512 KB browser limits and application return for the Compute adapter   |
| `compute/server.ts`                                                                       | Original application-lifetime guard removed November 10; API can sleep between requests                  |
| `package.json`, `package-lock.json`                                                       | Supported `@prisma/compute` runtime dependency and reproducible dependency lock                          |
| `src/core/config/app-config.ts`                                                           | Centralized validated WhatsApp configuration, feature flags and encryption-key checks                    |
| `src/core/jobs/job-locks.ts`                                                              | Historical lease keys; runtime helper removed November 10, database table retained inert                |
| `src/core/util/dates.ts`                                                                  | Shared `Asia/Beirut` timezone constant                                                                   |
| `src/domain/attendance/attendance-time.ts`                                                | Reuses/re-exports the shared timezone without changing attendance rules                                  |
| `prisma/contract.prisma`                                                                  | Minimal authoritative models, relations, constraints, indexes and member consent column                  |
| `prisma/contract.json`, `prisma/contract.d.ts`                                            | CLI-emitted contract/runtime types                                                                       |
| `migrations/app/20261102T1218_whatsapp_coexistence_inbox/*`                               | Reviewed versioned migration definition, hash and operation/SQL plan                                     |
| `migrations/snapshots/6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c/*` | CLI-emitted target contract snapshot                                                                     |
| `eslint.config.mjs`                                                                       | Missing ESLint 9 configuration restored with recommended checks                                          |

### Backend WhatsApp transport and admin interface

| File                                                 | Responsibility                                                                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/domain/whatsapp/whatsapp.service.ts`            | Existing GET/HMAC webhook service; deterministic normalization and durable acceptance error handling                         |
| `src/domain/whatsapp/whatsapp.controller.ts`         | Existing exact callback routes reused                                                                                        |
| `src/domain/whatsapp/whatsapp-events.ts`             | Existing event-acceptance interface reused                                                                                   |
| `src/domain/whatsapp/whatsapp-inbox.service.ts`      | Transactional event persistence, atomic claims, scoped processing, retries and expired attempt cleanup                       |
| `src/domain/whatsapp/whatsapp-messaging.service.ts`  | Durable outbound queue, recipient binding, template validation, service-window reply, safe retries and status reconciliation |
| `src/domain/whatsapp/whatsapp-graph.ts`              | Provider requests, timeout/error redaction, pagination and safe retry classification                                         |
| `src/domain/whatsapp/whatsapp-connection.service.ts` | Code exchange, authoritative asset verification, encrypted token, WABA subscription, sync and admin activation               |
| `src/domain/whatsapp/whatsapp-admin.controller.ts`   | Existing protected-admin patterns for status, attempts, completion, synchronization and activation                           |
| `src/domain/whatsapp/whatsapp.jobs.ts`               | Historical inbox/outbox/cleanup scheduler; file removed November 10                                                          |
| `src/domain/whatsapp/whatsapp.module.ts`             | One WhatsApp module; wires durable acceptor and exports the outbound service                                                 |

### Backend identity and gym business logic

| File                                             | Responsibility                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `src/domain/identity/member-accounts.service.ts` | Reuses prepared account creation within the caller's verification transaction                                           |
| `src/domain/identity/identity.service.ts`        | Pending references/poll claims, exact sender consumption, atomic reply callback and member preferences                  |
| `src/domain/identity/auth.controller.ts`         | Feature-flag signup response, existing session claim and protected preference routes                                    |
| `src/domain/identity/dto/auth.dto.ts`            | Poll/preference request validation; birthday remains optional                                                           |
| `src/domain/memberships/membership-whatsapp.ts`  | Pure calendar/consent/renewal eligibility and SQL helpers reused before actual delivery                                 |
| `src/domain/memberships/memberships.service.ts`  | Queues eligible birthday/expiry messages with stable keys and recipient/expiry snapshots                                |
| `src/domain/memberships/membership.jobs.ts`      | Historical 09:00 daily queueing job; file removed November 10                                                             |
| `src/domain/memberships/memberships.module.ts`   | Imports the existing WhatsApp module for the outbound channel                                                           |
| `src/core/auth/session.service.ts`               | Transaction-aware session creation makes browser claim and session persistence atomic; removes one unused crypto import |

### Backend tests and documentation

| File                                                                                                    | Responsibility                                                                                             |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `test/whatsapp-automations.unit.spec.ts`                                                                | Calendar, leap-day, phone/consent and exact confirmed-renewal cases                                        |
| `test/whatsapp-automations.int.spec.ts`                                                                 | Actual database selection, opt-out, delayed delivery, status/renewal and timezone cases                    |
| `test/whatsapp-inbox-signup.int.spec.ts`                                                                | Real HTTP/database signup, isolation, deduplication, concurrency, rollback, atomic reply and consent cases |
| `test/whatsapp-messaging.unit.spec.ts`                                                                  | Provider/approved-template validation cases                                                                |
| `test/whatsapp-messaging.int.spec.ts`                                                                   | Durable submission, safe/ambiguous retries, send-time suppression and reconciliation                       |
| `test/whatsapp-webhook.int.spec.ts`, `test/whatsapp-config.unit.spec.ts`                                | Existing callback/config security coverage retained and updated for the durable integration                |
| `test/setup.ts`, `test/helpers/test-app.ts`                                                             | Disposable database setup/cleanup and controlled scheduling for integration verification                   |
| `test/search.unit.spec.ts`                                                                              | Existing membership search harness supplies the added constructor dependencies                             |
| `test/admin-portal.int.spec.ts`, `test/content-cms.int.spec.ts`, `test/money-serialization.int.spec.ts` | Small pre-existing lint-only corrections                                                                   |
| `docs/whatsapp-implementation-report.md`                                                                | This implementation, migration, environment and activation record                                          |
| `docs/whatsapp-webhook.md`                                                                              | Current callback setup, durable acceptance and manual activation guidance linked to this report            |

Unrelated pre-existing workspace edits are not implementation deliverables merely because they appear in `git status`.

### Frontend

| File                                                           | Responsibility                                                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/app/admin/(admin-app)/whatsapp/page.tsx`                  | Protected admin WhatsApp route                                                                                 |
| `src/components/admin/screens/whatsapp.tsx`                    | Coexistence connection, status, history choice, reconnection, sync and activation UI using existing primitives |
| `src/lib/admin/whatsapp-signup.ts`                             | Trusted Meta origin/session-event parser with Coexistence-only completion                                      |
| `src/lib/api/admin/whatsapp.ts`                                | Typed existing API-client wrappers for protected WhatsApp endpoints                                            |
| `src/components/admin/shell/nav.ts`, `src/lib/admin/routes.ts` | Existing admin navigation/route registration                                                                   |
| `src/components/portal/screens/sign-up.tsx`                    | Existing signup flow extended with prefilled WhatsApp action and poll state; no manual OTP                     |
| `src/components/portal/screens/whatsapp-preferences.tsx`       | Separate opt-in/out choices for birthday and expiry notifications                                              |
| `src/components/portal/screens/profile.tsx`                    | Adds preferences to the existing profile experience                                                            |
| `src/lib/api/portal/session.ts`                                | Typed signup/poll integration with the existing member session flow                                            |
| `src/lib/api/portal/whatsapp.ts`                               | Protected preference API client                                                                                |
| `src/lib/portal/provider.tsx`, `src/lib/portal/repository.ts`  | Existing portal signup/session abstraction extended coherently                                                 |
| `src/lib/portal/copy.ts`, `src/app/portal/portal.css`          | Localized verification/preference copy and supporting styles                                                   |
| `tests/unit/whatsapp-signup.test.ts`                           | Trusted origin, payload and Coexistence completion parser coverage                                             |

## 11. Ordered deployment and manual activation checklist

1. Finish and record the required local checks and conditional production migration preflight. Confirm the production backup, migration history, schema and deployed-version compatibility. Do not force drift or bypass a failed gate.
2. Configure the production callback secret/token, App ID, configuration ID, `v26.0` and backed-up encryption key in Prisma Console. Keep both WhatsApp feature flags `false` initially. Do not replace existing secrets blindly.
3. **Wait for the user's application deployment instruction.** A database migration does not deploy the backend/frontend code. Use the established deployment procedure; do not commit or push as a substitute for approval.
4. After the authorized release, verify health/readiness and the exact public callback. Test GET's plain-text challenge and a controlled correctly signed POST whose events are durably present. A GET-only success is insufficient.
5. Verify bounded event processing and the authenticated manual inbox/outbox
   recovery endpoint. Keep `AUTOMATION_TASKS_ENABLED=false` by default. There is
   no backend clock or lifetime guard to deploy, and `JOBS_ENABLED` is obsolete.
   External scheduling is deferred at the user's request; do not rely on
   unattended birthday/reminder delivery. Manual task bootstrap and due
   dispatch remain available in a controlled task-enabled window.
6. In Meta's existing app, set the callback URL to `https://api.b2-ladies-gym.com/api/whatsapp/webhook` and the identical configured Verify Token. After durable POST acceptance is deployed and verified, retain unrelated subscriptions and subscribe these required fields:

   | Field                | Target state |
   | -------------------- | ------------ |
   | `messages`           | Subscribed   |
   | `account_update`     | Subscribed   |
   | `history`            | Subscribed   |
   | `smb_app_state_sync` | Subscribed   |
   | `smb_message_echoes` | Subscribed   |

7. Confirm the existing Embedded Signup configuration `1413417447199931` uses the supported **v4 Coexistence** path, system-user token configuration and `whatsapp_business_management` / `whatsapp_business_messaging`. Allowlist the actual production frontend origin in Meta App Domains and Facebook Login for Business JavaScript SDK domain settings. Review app/provider eligibility, live-mode permissions and Meta App Review/publishing requirements for the actual production account. No app publishing was performed by this implementation task.
8. Have the authorized gym admin complete the real `/admin/whatsapp` onboarding with the existing WhatsApp Business App account. Preserve the owner's history-sharing choice. Verify the retrieved WABA/Phone Number IDs and confirmed WABA-to-app subscription; do not treat previous unverified IDs as production credentials.
9. Begin initial synchronization immediately within Meta's 24-hour window and keep the WhatsApp Business App open during the sync. Inspect real history/contact request and batch progress. A contact update marked receiving or an ambiguous request must be reconciled rather than reported as a completed full import.
10. Review and obtain approval for the exact birthday/expiry templates and matching language/parameter order. Gather explicit member notification choices. Do not send test messages to real members as part of development verification.
11. Once the connection, token, durable endpoint and reliable workers pass operational checks, enable `WHATSAPP_SIGNUP_VERIFICATION_ENABLED` if the gym chooses to activate the agreed verification flow. Keep ordinary signup behavior available through the established flag until this point.
12. Keep automatic birthday/reminder activation deferred until a separately
    requested external trigger and durable recovery path are verified. The
    global message flag and the connection's admin control do not themselves
    execute future tasks. A new/reconnected account starts with that control
    disabled. Inspect manually processed queue/delivery results and reconcile
    `UNKNOWN` outcomes before any deliberate resend.

No automatic Meta app publishing, real signup, real messages, phone registration/migration, DNS change, GitHub commit/push or application deployment is part of the completed local work.

## 12. Final component status

| Component                             | Current recorded status                                                                                           |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Member WhatsApp verification          | Implemented and verified locally; production feature flag initially disabled                                      |
| Optional birthday profile             | Preserved and verified locally                                                                                    |
| Webhook GET verification              | Existing secure behavior retained and tested; verify configured production challenge during deployment            |
| Webhook POST signature validation     | Retained and tested; verify configured production signing secret during deployment                                |
| Durable event inbox                   | Implemented and locally migrated/tested                                                                           |
| Coexistence event processing          | Durable archive, scoped processing and sync progress implemented/tested locally                                   |
| Embedded Signup frontend              | Implemented locally; real Meta completion remains manual                                                          |
| Backend token exchange                | Implemented with authoritative asset/subscription verification; real connection remains manual                    |
| WhatsApp connection                   | No real authoritative production connection completed by this task                                                |
| Birthday automation                   | Implemented/tested; disabled pending connection/templates/consent/reliable production scheduling/admin activation |
| Membership expiry reminders           | Implemented/tested with confirmed-renewal recheck; disabled pending the same prerequisites                        |
| Local development/test migration      | PASS                                                                                                              |
| Production preflight/backup/migration | PASS: fresh verified backup, no drift, reviewed migration applied, new schema verified and API ready              |
| Full regression/final builds          | PASS: 36 backend suites / 616 tests, 66 frontend unit tests, types, lint and builds                               |
| Production deployment                 | Not performed; requires user instruction                                                                          |
| Reliable timed execution              | External scheduler explicitly deferred; legacy backend jobs/lifetime guard removed; manual task operations only   |
| Meta webhook subscriptions            | Manual action after deployed durable endpoint is ready                                                            |
| Meta App Review/publishing            | Manual production-account eligibility/action; not performed                                                       |
| Ready for real activation             | No — remaining production and Meta prerequisites must be completed                                                |

Official documentation used for the onboarding version distinction includes [Embedded Signup v4](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-4), [Embedded Signup versions](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/versions), [Embedded Signup overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview) and Meta's current WhatsApp Business App/Coexistence documentation available through its [documentation index](https://developers.facebook.com/documentation/business-messaging/whatsapp/llms.txt). The existing deployment runbook remains [deployment.md](deployment.md).
