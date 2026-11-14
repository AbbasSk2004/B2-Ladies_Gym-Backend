# B2 Ladies Gym — Security and Cloudflare Automation Verification

Verified locally on **November 12, 2026**, in the Asia/Beirut timezone.

**Release recommendation: Ready for release review.** Local implementation and relevant checks are complete. Cloudflare configuration, deployment, production provider verification and controlled business activation remain separate release actions. The code is uncommitted; customer messaging stays disabled. A policy restriction leaves ignored temporary verification files requiring manual cleanup.

## 1. Git and repository state

The workspace root contains separate backend and frontend repositories. This task changes only the backend repository.

- Original interrupted implementation: `main` at `a827ae42c56e06a89f98f481ed27ef981dc6db79`, initially clean according to the recovered chat.
- Continuation start: the same branch/HEAD, **20 modified tracked files and 26 new untracked source/config/test files**, with no staged changes. These were the existing interrupted task implementation.
- Final branch/HEAD: unchanged `main` at `a827ae42c56e06a89f98f481ed27ef981dc6db79`.
- Final inventory: **21 modified tracked files, 28 added untracked files, zero deleted tracked files**, including this report and the security appendix.
- The earlier prompt's `a3c0721146352ccb0857d31758873555b1e62aee` was not the current HEAD.
- Existing user/task work was preserved. No reset, clean, stash, stage, commit, push, merge or publish occurred.
- Relevant ignored files were identified without displaying credentials: local/preview/production environment files, `.scheduler-secrets/`, `.security-work/`, build outputs, dependency directories, and previous migration/backup evidence. Private archives and credentials were preserved.

Modified tracked files, relative to the backend repository:

```text
.env.example
.github/workflows/prisma-deploy.yml
.gitignore
docs/event-driven-automation.md
package-lock.json
package.json
src/core/auth/auth.decorators.ts
src/core/auth/auth.guards.ts
src/core/config/app-config.ts
src/core/mail/mail.service.ts
src/core/prisma/prisma.service.ts
src/domain/automation/automation-time.ts
src/domain/automation/automation.module.ts
src/domain/automation/automation.service.ts
src/domain/whatsapp/whatsapp-connection.service.ts
src/domain/whatsapp/whatsapp-graph.ts
src/domain/whatsapp/whatsapp-inbox.service.ts
src/domain/whatsapp/whatsapp-messaging.service.ts
src/domain/whatsapp/whatsapp.module.ts
test/automation-tasks.int.spec.ts
test/automation-time.unit.spec.ts
```

Added files:

```text
cloudflare-scheduler/.dev.vars.example
cloudflare-scheduler/.gitignore
cloudflare-scheduler/README.md
cloudflare-scheduler/package-lock.json
cloudflare-scheduler/package.json
cloudflare-scheduler/src/auth.ts
cloudflare-scheduler/src/scheduler.ts
cloudflare-scheduler/src/worker.ts
cloudflare-scheduler/test/auth.test.mjs
cloudflare-scheduler/test/runtime/worker.test.mjs
cloudflare-scheduler/test/scheduler.test.mjs
cloudflare-scheduler/tsconfig.json
cloudflare-scheduler/wrangler.jsonc
docs/security-hardening-2026-11-12.md
docs/security-automation-report-2026-11-12.md
src/domain/automation/automation-scheduler.controller.ts
src/domain/automation/automation-scheduler.service.ts
src/domain/automation/scheduler-auth.ts
src/domain/automation/scheduler-sync.service.ts
test/cloudinary-upload.unit.spec.ts
test/mail-security.unit.spec.ts
test/mail-starttls.unit.spec.ts
test/scheduler-auth.unit.spec.ts
test/scheduler-endpoints.int.spec.ts
test/scheduler-query.int.spec.ts
test/scheduler-sync.unit.spec.ts
test/upload-security.unit.spec.ts
test/whatsapp-deadline.unit.spec.ts
```

No PostgreSQL contract or migration file changed. Contract emission retained storage hash `d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2`; generated contract artifacts have no final Git diff.

## 2. Security results

Fresh backend audits report:

| Audit | Findings |
| --- | --- |
| Production only | **0** |
| Full dependency tree | **26 affected package entries: 18 moderate, 8 low, 0 high, 0 critical** |
| Worker, full dependency tree | **0** |
| Worker, production only | **0** |

The saved original November 12 baseline reported three high production entries and 39 full-tree entries (17 high, 13 moderate, nine low). The final numbers above come from fresh audits during this continuation. Audit registries can change independently of the lockfile; a transient audit response showed 25 entries, and the final captured report consistently records 26.

Nest common/core/platform-express/testing were aligned from **11.2.7 to 11.2.9**. `@nestjs/platform-express@11.2.9 → multer@2.5.0` replaces Multer 2.4.0 and resolves **GHSA-q7qp-rjg7-q26m** without a Multer override. No other installed Multer version remains. Express 5.2.1, body-parser 2.4.0 and qs 6.17.1 improvements were retained.

Nodemailer moved from **6.10.1 to 10.5.0**; `@types/nodemailer` moved from 6.4.24 to the latest published 8.0.2. The supported Node requirement is met by the backend's >=22.19.0 minimum. SMTP configuration, authentication, sender, password-reset subject/code and text-only content remain compatible. TLS certificate validation remains enabled, and non-implicit-TLS delivery requires STARTTLS. File and URL content reads are disabled. The recipient is validated as one mailbox and passed as a structured address; ambiguous lists, display names, comments, control characters and quoted angle brackets are rejected. Ordinary spaces, plus addresses, quoted local parts and internationalized domains were checked against the real patched MIME/envelope parser. The original password-reset email did not contain an HTML alternative, so none was introduced.

Upload checks exercised the real administrator session/CSRF route and Multer interceptor: successful accepted MIME types, invalid types, 10 MiB limits, invalid fields/folders, interrupted multipart streams, subsequent successful uploads and provider failures. Memory storage creates no temporary disk file. Cloudinary upload signing/bytes/results/timeouts were verified with mocks; no real asset was uploaded or deleted.

### Every changed package and resolved version

This table compares the current lockfile against HEAD. Paths distinguish duplicate installations and deduplication. Some compatible updates were already installed by the interrupted run. All lockfile changes were generated by npm.

| Lockfile package path | Previous | Result |
| --- | --- | --- |
| node_modules/@chevrotain/cst-dts-gen/node_modules/lodash | 4.17.21 | Removed / deduplicated |
| node_modules/@chevrotain/gast/node_modules/lodash | 4.17.21 | Removed / deduplicated |
| node_modules/@hono/node-server | 1.19.9 | 1.19.19 |
| node_modules/@nestjs/common | 11.2.7 | 11.2.9 |
| node_modules/@nestjs/core | 11.2.7 | 11.2.9 |
| node_modules/@nestjs/platform-express | 11.2.7 | 11.2.9 |
| node_modules/@nestjs/testing | 11.2.7 | 11.2.9 |
| node_modules/@prisma/composer-cli/node_modules/undici | 7.30.0 | 7.30.2 |
| node_modules/@prisma/composer-cli/node_modules/valibot | 1.2.0 | 1.5.0 |
| node_modules/@prisma/composer-prisma-cloud/node_modules/alchemy/node_modules/undici | 7.30.0 | Removed / deduplicated |
| node_modules/@prisma/composer-prisma-cloud/node_modules/valibot | 1.2.0 | 1.5.0 |
| node_modules/@prisma/composer/node_modules/undici | 7.30.0 | 7.30.2 |
| node_modules/@prisma/composer/node_modules/valibot | 1.2.0 | 1.5.0 |
| node_modules/@types/nodemailer | 6.4.24 | 8.0.2 |
| node_modules/@typescript-eslint/eslint-plugin | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/eslint-plugin/node_modules/ignore | 7.0.12 | 7.0.14 |
| node_modules/@typescript-eslint/parser | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/project-service | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/scope-manager | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/tsconfig-utils | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/type-utils | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/types | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/typescript-estree | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/typescript-estree/node_modules/brace-expansion | 5.0.12 | 5.0.13 |
| node_modules/@typescript-eslint/utils | 8.71.1 | 8.72.2 |
| node_modules/@typescript-eslint/visitor-keys | 8.71.1 | 8.72.2 |
| node_modules/chevrotain/node_modules/lodash | 4.17.21 | Removed / deduplicated |
| node_modules/fast-uri | 3.1.8 | 3.1.9 |
| node_modules/fast-xml-parser | 5.11.2 | 5.12.0 |
| node_modules/hono | 4.11.4 | 4.13.18 |
| node_modules/is-unsafe | 2.0.2 | 2.0.3 |
| node_modules/multer | 2.4.0 | 2.5.0 |
| node_modules/nodemailer | 6.10.1 | 10.5.0 |
| node_modules/typescript-eslint | 8.71.1 | 8.72.2 |
| node_modules/undici | 8.11.2 | 8.12.4 |
| node_modules/@prisma/composer-prisma-cloud/node_modules/undici | Added | 7.30.2 |

The direct requested ranges changed to Nest common/core/platform-express/testing ^11.2.9, Nodemailer ^10.5.0, and @types/nodemailer ^8.0.2. The latest published Nodemailer type package is 8.0.2; the application uses the established createTransport/sendMail API supported by those definitions. Existing Effect overrides were preserved. Narrow development overrides keep @prisma/dev@0.20.0 on @hono/node-server 1.19.19, hono 4.13.18, and valibot 1.5.0; lodash 4.17.21 resolutions are raised to 4.18.1. These fix compatible advisory ranges without migrating Prisma/Composer, Nest, or Jest to another major.

The isolated Worker adds Wrangler **4.160.1**, Miniflare **5.20261110.1-beta**, Workers types **5.20261112.1**, and TypeScript **5.9.3** as local development/build dependencies. Its complete lockfile is independent of the Nest/Compute runtime.

### Remaining findings

The four remaining advisory roots affect development tools:

| Root | Severity | Dependency exposure | Deferral and mitigation |
| --- | --- | --- | --- |
| `@hono/node-server` 1.19.19, GHSA-rmxm-3fg6-px4f | Moderate | Prisma/Alchemy local static server | Patched adapter starts at 2.1.3; replacing major 1 requires upstream compatibility review. Keep developer servers on localhost. |
| `glob` 13.0.6, GHSA-3g3m-2fjr-6pw4 | Moderate | Nest CLI and Prisma Compute file tracing | Patched releases require major 14 outside parent ranges. Use trusted repository inputs and bounded CI jobs. |
| `minimatch` 10.2.6, GHSA-g3hv-75wg-m249 | Moderate | Glob and TypeScript ESLint patterns | Patched releases require major 11 outside parent ranges. Do not feed untrusted patterns to build/lint tools. |
| `deepmerge` 4.3.1, GHSA-gcqx-w48m-w2h4 | Low | Jest and fork-ts-checker configuration | Latest published release remains affected. Keep configuration trusted; replacement is a separate toolchain change. |

All 26 affected entries, exact installed paths, inherited dependency effects, advisory links and resolved advisory roots are listed in [the security appendix](security-hardening-2026-11-12.md). The registry still reports TypeScript ESLint 8.72.2 as latest; inherited `fixAvailable: true` does not establish a newer compatible release. No unsafe toolchain major upgrade, downgrade or `npm audit fix --force` was performed.

The production release security goal is satisfied: no unresolved high or critical production dependency finding remains.

## 3. Automation architecture

```mermaid
flowchart LR
    E[Member, membership and webhook events] --> P[(PostgreSQL tasks, inbox and outbox)]
    E --> C[Post-commit signed notification]
    C --> W[Cloudflare Worker]
    R[Five-minute Cloudflare Cron] --> W
    W --> D[Singleton SQLite Durable Object alarm]
    D --> S[Signed backend schedule and dispatch endpoints]
    S --> P
    S --> A[Existing bounded automation and WhatsApp workers]
    A --> P
    A --> M[Meta WhatsApp API]
    M --> H[Existing signed inbound and delivery webhooks]
    H --> P
```

1. Existing business transactions create/update/cancel tasks in `automation_tasks`. PostgreSQL is authoritative for timestamps, business snapshots, claims, retry state and completion.
2. `PrismaService.runInTransaction` coalesces keyed post-commit hooks and invokes them only after COMMIT. Rollback never notifies. No external request holds a PostgreSQL transaction open.
3. `SchedulerSyncService` sends HMAC-authenticated `POST /sync` with exactly `{}`. Notifications are coalesced, bounded to eight seconds, and best effort; a missed notification cannot erase the committed task.
4. The singleton Durable Object persists a near-term refresh alarm **before acknowledging** synchronization. Its next alarm reads the authoritative schedule. This deliberate variation avoids making a transaction's post-commit notification wait for a sleeping Compute instance to answer.
5. All Durable Object operations are serialized. Notifications contain no timestamp or task data, so concurrent/out-of-order notifications cannot supply stale scheduling state.
6. `GET /api/v1/internal/automation/schedule` reads actionable task/inbox/outbox timestamps and abandoned lease boundaries. Pending tasks are ordered by `GREATEST(scheduled_at,next_attempt_at)`, preventing a later scheduled task with an older retry timestamp from concealing earlier executable work.
7. An alarm that sees due work invokes `POST /api/v1/internal/automation/dispatch`. The existing workers process a bounded batch: up to ten inbox events, twenty automation tasks and one outbox send, under a 25-second overall execution budget with smaller stage budgets.
8. Task claims use PostgreSQL `FOR UPDATE SKIP LOCKED`, UUID claim tokens and two-minute leases. Processing verifies current ownership; expired claims are recoverable. Task attempts and transient backoff are bounded; exhausted tasks become `FAILED` with safe failure reasons.
9. The existing outbox enforces message identity and pre-send eligibility. Cloudflare never sends WhatsApp messages or creates a second outbox. An accepted/ambiguous provider send remains subject to durable delivery reconciliation; `UNKNOWN` is not blindly resent.
10. After dispatch, the backend returns the next wake-up. The object sets the next alarm or removes it for an empty/disabled queue. A no-progress overdue callback uses a short explicit cooldown; ordinary future timestamps do not prevent a new earlier notification.
11. Callback errors, invalid responses and timeouts persist another alarm using exponential backoff/jitter, capped at five minutes. Error bodies are cancelled instead of retaining unused outgoing connections. Explicit retries and reconciliation continue beyond Cloudflare's finite automatic alarm retries.
12. Five-minute Cron refreshes the alarm from PostgreSQL; it does not directly dispatch or scan members. Recovery from a missed registration is normally within five minutes plus backend availability and the one-second alarm floor. Quota exhaustion/outages/cooldowns can extend this.

Both directions use distinct runtime secrets, HMAC-SHA256 over the Unix timestamp, method, exact path and raw-body hash, a five-minute replay window, and safe signature comparison. Extra content, query strings and unauthorized routes are rejected. Duplicate signed callbacks inside the window are normal and rely on durable idempotency. Machine endpoints bypass cookie lookup only while applying their own signature guard; session cookies cannot authenticate them. The verified path contains `/api/v1` once.

No competing business queue, scheduling database, message dispatcher, polling timer, keep-alive interval or AwakeGuard was added. `JOBS_ENABLED` remains absent from application configuration. Compute `waitUntil` only gives the bounded post-commit notification a best-effort lifetime; correctness depends on PostgreSQL and external reconciliation.

Operational visibility reuses safe aggregates: due count, oldest overdue date, active/expired leases, retrying/permanently failed tasks, outbox failures and recent dispatch/sync timestamps. Routine schedule reads do not run broad monitoring counts. The signed Worker status exposes current alarm/cooldown and operational timestamps without members/messages. Backend timestamps are process-local and reset after Compute restarts; Worker state/logs and durable database counts provide the complementary evidence.

## 4. Business event behavior

### Birthday creation, change and recurrence

With task scheduling enabled, existing eligible member creation/profile hooks register **two occurrences**: the upcoming birthday and the following year, at **08:00 Asia/Beirut**. Existing active-member and phone-bound birthday-consent behavior is preserved; granting consent or changing the phone/profile refreshes scheduling. Birthday changes supersede obsolete pending occurrences with stable calendar-based idempotency keys.

A delivered/read callback conclusively completes the occurrence and maintains the future horizon. Accepted `SENT` or ambiguous `UNKNOWN` status does not imply delivery or create duplicate recurrence. Legacy delivery history is respected. February 29 falls on **March 1 in non-leap years**, and on February 29 in leap years.

Unrelated edits after 08:00 preserve an already registered same-day pending/processing/queued greeting. An absent/cancelled/suppressed occurrence is not recreated as a late greeting. Pre-send checks revalidate birthday snapshot, business date/year, active membership identity, phone/consent, connection and template.

### Membership reminders and renewals

Activation/expiry edits schedule the reminder at **08:00 Beirut exactly three local calendar days before the effective expiration date**. Calendar arithmetic and UTC conversion use the existing Temporal utilities, including DST. The existing purchased-duration, legacy-midnight and consecutive-renewal rules are preserved.

An expiry change cancels the obsolete snapshot. Confirmed consecutive paid renewal suppresses the preceding reminder. Dispatch and send recheck the current subscription, expected expiry, member status, payment/renewal state, consent, phone and WhatsApp connection; a stale scheduled row does not authorize sending.

The continuation fixed a profile-edit edge case: an existing same-day reminder now survives an unrelated edit after 08:00 and retains its existing outbox identity. Absent or cancelled late reminders remain uncreated. In-app reminder behavior remains available under the existing business rules; WhatsApp delivery has the additional paid/consent/configuration checks.

The pre-existing `MEMBERSHIP_EXPIRY` action remains as implemented. This task introduced no new expiration action or membership-duration policy.

### WhatsApp verification

The backend issues a verification reference valid for **15 minutes**. Existing signed inbound webhooks durably process messages and atomically validate sender/account/reference binding and consume the challenge. Expired, invalid, consumed, replayed and superseded references are rejected regardless of cleanup jobs. No inbound polling or new verification queue was added.

A separate browser claim grace period after successful verification does not extend the original reference's 15-minute message validity. Existing feature flags and Meta prerequisites remain unchanged.

## 5. Cloudflare free-tier assessment

Official documentation was checked on November 12, 2026:

| Free allowance | Documented limit |
| --- | --- |
| Worker requests | 100,000/day |
| Worker HTTP/Cron CPU | 10 ms/invocation |
| Worker memory | 128 MB |
| Cron triggers | 5/account; this design uses 1 |
| Durable Object requests, including alarms | 100,000/day |
| Durable Object duration | 13,000 GB-seconds/day |
| SQLite row reads | 5 million/day |
| SQLite writes, including alarm changes | 100,000/day |
| SQLite storage | 5 GB/account |

SQLite-backed Durable Objects are available on Workers Free. Alarm delivery is at least once, with six automatic retries after failure; durable application retries and Cron recovery supply the longer recovery path. Durable Objects have a separate active-CPU limit and alarms/Cron have finite wall-time limits; network waiting is distinct from CPU.

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/). The older alarms overview still says three Free Cron triggers, while the current limits table says five; verify the actual selected account quota before release. Only one is required.

Five-minute reconciliation contributes **288 Cron invocations and 288 Durable Object requests/day**. An illustrative 100 notifications and 100 alarms yields about **488 Durable Object invocations, roughly 1,000 SQLite writes, and 488 backend callbacks/day**, plus status checks/retries. At a conservative 128 MB and fifty seconds per callback, that is approximately **3,123 GB-seconds/day**. State is one small operational record independent of member count.

These are estimates, not measured production usage. Other Workers and Durable Objects share account allowances. Earlier setup recorded the selected account as Free with zero Worker usage; this continuation did not inspect current billing/account usage or use the saved API token. Free allowance exhaustion rejects operations until capacity resets; it does not automatically purchase paid service. Prisma Compute/database calls still consume their own normal resources. Actual Free CPU/time/usage should be measured in the controlled release.

Required configuration:

| Name | Configure where |
| --- | --- |
| `SCHEDULER_SYNC_SECRET` | Backend runtime secret and matching Worker secret |
| `SCHEDULER_CALLBACK_SECRET` | Backend runtime secret and matching Worker secret; distinct from sync secret |
| `CLOUDFLARE_SCHEDULER_URL` | Backend Worker origin, without `/sync` |
| `AUTOMATION_SCHEDULER_ENABLED` | Backend runtime variable, currently false/default false |
| `BACKEND_BASE_URL` | Worker HTTPS backend origin, without `/api/v1` |
| `SCHEDULER_ENABLED` | Worker variable, checked-in false |
| `SCHEDULER` | SQLite Durable Object namespace binding for `GymScheduler` |

The local Wrangler `v1/new_sqlite_classes` declaration is Cloudflare resource metadata; it is not a PostgreSQL migration. No Cloudflare resource was created or deployed by local validation.

The recovered earlier chat records that a permanent API token was explicitly approved and saved in ignored `.scheduler-secrets/cloudflare-scheduler-2026-11-12.txt`. That file was preserved, not displayed or used during this continuation. A deployment token is an operator credential and must not be included in Worker runtime secrets.

Before a separate deployment, the user/operator must verify Free/account capacity; review/release the backend endpoints and matching secrets; configure Worker secrets/origin/binding; deploy the Worker initially disabled; configure its actual URL in the backend; verify signed health/status/schedule calls; then perform the approved bounded bootstrap and controlled flag activation. [The Worker README](../cloudflare-scheduler/README.md) gives the complete sequence and local commands. Cron updates can initially take up to fifteen minutes to propagate.

**This integration is implemented and validated locally. It is not claimed to be operational in production.**

## 6. Test results

| Check | Exact result |
| --- | --- |
| Full backend unit suite | **29 suites, 388 tests passed**, 0 failed; 54.126 s |
| Full backend integration suite | **22 suites, 456 tests passed**, 0 failed; 218.276 s |
| Backend total | **51 suites, 844 tests passed** |
| Focused mail/upload rerun | 4 suites, 45 passed; included in full unit totals |
| Focused business-unit rerun | 5 suites, 51 passed; included in full unit totals |
| Backend TypeScript check | Passed, including final `tsc --noEmit` |
| Compute TypeScript check | Passed, including final `tsc -p tsconfig.compute.json` |
| Nest build | Passed; `dist/src/main.js` exists |
| Compute build | Passed; 1,709 modules, 6,614,039-byte bundle |
| Backend lint | Passed; rerun after final business-source edits |
| Worker TypeScript check | Passed |
| Worker native tests | **35 passed**, 0 failed |
| Actual SQLite Miniflare/workerd tests | **11 passed**, 0 failed: ten subtests and their parent |
| Wrangler local build/dry-run | Passed; **13.42 KiB**, gzip **3.96 KiB** |
| Backend full/production audits | 26 development entries / 0 production entries |
| Worker full/production audits | 0 / 0 |
| Changed workflow YAML | Parsed successfully; main trigger, verify dependency and production approval environment retained |
| `git diff --check` | Passed |
| Frontend checks | Not needed: no frontend code/contracts changed |
| E2E/browser tests | Not run, as requested; no UI change |

The focused new checks verify mail recipient security/TLS, real multipart abort behavior, claims/leases/concurrent workers/retry exhaustion, outbox identities and ambiguous delivery, disabled behavior, task time/recurrence/renewal changes, signed machine routes, post-commit notification failures, earliest-task ordering, same-day reminder preservation, Worker persistence/concurrency/cooldown/timeouts and actual SQLite alarm behavior.

The restricted Windows environment makes `os.userInfo()` fail in tsx bootstrap. Initial attempts stopped before assertions. A temporary ignored preload catches only that exact `ERR_SYSTEM_ERROR/uv_os_get_passwd` failure and supplies the environment username for tsx's IPC path; assertions, application behavior and security checks remain unchanged. Normal Windows/CI can use the standard npm test scripts.

Expected warnings/logs: Node experimental VM Modules; existing Prisma exact-name SQL comparison warnings for 40 checks/11 objects and two existing redundant indexes; a skill-sync bookkeeping warning although the read skill matches installed Prisma rc.17; CRLF normalization notices; intentional upload abort/database-unavailable/payment-interruption/webhook-failure fixtures; unsuccessful localhost frontend revalidation while no frontend server was running. They did not cause test/build failures. No schema cleanup was attempted for existing warnings.

No real mail, Meta send, Cloudinary upload/delete, live Cloudflare resource or production database was used. Test databases were restricted to the disposable `localhost:5433/ladies_gym_test` destination.

All test SMTP/HTTP servers and workerd were closed/disposed. Localhost ports 3000, 3001 and 8787 have no listeners. Existing dependencies, build artifacts and previous backup/evidence directories were preserved. Automatic command policy rejected both recursive cleanup and deletion of an individually named generated file; ignored temporary `cloudflare-scheduler/.wrangler/`, `cloudflare-scheduler/dist/`, and new `.security-work/` review-cache/audit/generator/preload files remain for manual cleanup. No temporary files were added to tracked source.

## 7. Outstanding blockers and manual release work

There is **no unresolved local implementation or PostgreSQL schema blocker**.

The separate release requires:

- Review and approval of the uncommitted backend/Worker changes.
- Confirmation of selected Cloudflare Free/account capacity and actual usage.
- Matching backend/Worker runtime secrets and correct callback origins.
- Cloudflare Worker/SQLite binding deployment and Prisma Compute release.
- Authenticated provider/SMTP certificate checks and controlled real-account verification.
- Existing Meta Coexistence/account connection, approved templates, language and member consent prerequisites.
- Explicit controlled activation and bounded existing-member bootstrap; neither was performed here.
- Manual deletion of only the new ignored temporary verification files because command policy rejected cleanup. Preserve the existing private credentials, prior audit baselines, backups and migration evidence.

No database migration approval is needed for this implementation. Customer messaging must remain disabled until the separate release and validation sequence is agreed.

## 8. Production safety

During this continuation:

- **No production data was changed or production API mutation invoked.**
- **No production environment variable or secret was changed.** Local/preview/production environment-file fingerprints were stable across verification.
- **No PostgreSQL migration was created or applied**, locally or in production.
- **No feature flag was enabled.** `AUTOMATION_TASKS_ENABLED`, `WHATSAPP_AUTOMATIONS_ENABLED`, and `AUTOMATION_SCHEDULER_ENABLED` are absent in the existing environment files and resolve to false; example values are explicitly false. Worker `SCHEDULER_ENABLED` remains false.
- **No Cloudflare Worker was deployed**, account/billing setting changed, or production resource provisioned.
- **No commit, push, merge, application deployment or publish occurred.**
- **The backup subsystem was not modified**: no Backblaze implementation, backup script/workflow, retention setting or private archive changed.
- The previous explicitly approved API-token file and historical migration/backup evidence were preserved.

CI changes only add local Worker verification and the high/critical production audit gate. The production deployment trigger and approval environment remain unchanged.

## 9. Release recommendation

**Ready for release review.**

The production dependency security goal and locally testable scheduler/business requirements pass. The reviewed code can proceed to the separate Cloudflare/Compute configuration and release process. It must not be described as deployed or as active customer automation; account capacity, live provider behavior and controlled activation still require the listed release work. The ignored-file cleanup restriction is recorded transparently and does not affect the release source.

