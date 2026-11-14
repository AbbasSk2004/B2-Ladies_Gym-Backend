# Event-created birthday and membership tasks

## November 12 scheduler continuation

The local implementation now includes the isolated [Cloudflare SQLite Durable Object scheduler](../cloudflare-scheduler/README.md), signed backend machine endpoints, post-commit synchronization and five-minute external reconciliation. PostgreSQL and the existing inbox/outbox workers remain authoritative. All scheduler and business flags still default to false; production activation is a separate release step.

Birthday scheduling now maintains the next occurrence and the following year's occurrence, replenishing after conclusive delivery. An unrelated profile edit preserves an already registered birthday or membership reminder on its Beirut business date after 08:00, with current eligibility rechecked. Cancelled or absent late occurrences are not revived. See the [November 12 engineering and verification report](security-automation-report-2026-11-12.md) for the complete current behavior and release requirements.

The remaining sections record the November 10 implementation and database-application history. Statements that external scheduling was deferred describe that historical snapshot.

## November 10 implementation snapshot

The implementation prepares future business occurrences in `automation_tasks` and materializes outbound messages in the existing `whatsapp_outbox`. The task table records future dates, cancellations, claims and delivery completion; it is not a second message sender. The November 10 cleanup removed the backend's legacy scheduled jobs, polling recovery, scheduler registration and lifetime Compute guard. `JOBS_ENABLED` is no longer an application setting.

`AUTOMATION_TASKS_ENABLED` defaults to `false`. Disabled task hooks, bootstrap and dispatcher return before querying task tables. There is no legacy expiry/reminder fallback. The user explicitly deferred external scheduling: task execution and bootstrap currently have manual authenticated admin entry points only. Storing a future instant or enabling this flag does not wake the backend or execute a task automatically.

## Business dates and purchased periods

- Birthday and membership WhatsApp reminder tasks have an intended occurrence at **08:00 Asia/Beirut**, stored as UTC instants together with their local calendar date and IANA timezone. Temporal applies Lebanon's daylight-saving transitions. Automatic delivery at that instant remains unavailable while external scheduling is deferred.
- February 29 birthdays retain the existing policy: **March 1 in a non-leap year**, February 29 in a leap year.
- Entering or changing a birthday after today's 08:00 schedules the next legitimate future occurrence. It does not issue a late automatic greeting.
- A member receives at most one delivered birthday greeting per business year, including delivery history already present in the legacy outbox. Changing a future birthday cancels pending occurrences; completed delivery history is retained.
- The existing authoritative duration rule is the snapshotted `durationDaysAtPurchase`, not calendar-month arithmetic. Existing monthly-plan fixtures use 30 days. This differs from the prompt's assumption about calendar-month calculations; no new month-length inference was introduced.
- An immediate purchase adds the snapshotted days to its local purchase date, then grants the full calculated expiration date. Purchases at midnight, just after midnight and late in the same local date therefore have the same expiration date.
- A chained renewal or an approved `AFTER_CURRENT` plan adds the purchased days to the previous **inclusive expiration date**. Its new paid cycle starts at the previous period's exclusive end, and has exactly the purchased number of full local dates. This prevents an extra day accumulating on every renewal.
- Example: expiration date December 10, 2026; reminder December 7 at 08:00 Beirut (`06:00Z`); access ends December 11 at 00:00 Beirut (`December 10, 22:00Z`). A 30-day renewal expires January 9, with access ending January 10 at 00:00 Beirut.

`subscriptions.paid_period_starts_at` is a nullable snapshot of the new purchased allowance cycle. Its presence also distinguishes newly normalized exclusive-midnight ends from legacy inclusive end dates. Every legacy `ends_at`, including an end exactly at local midnight, retains its full local expiration date. This avoids interpreting a legacy midnight purchase as a new exclusive boundary and shortening its final day. Existing data is not rewritten.

Membership access uses authoritative start and effective end at each decision, independently of task execution. Subscription views expose both canonical exclusive `endsAt` and inclusive `expiresOn`. Rows previously marked `EXPIRED` remain expired; any historical data correction needs a separate reviewed action.

## Task lifecycle and transactions

Payment activation creates an expiry task and, when currently eligible, one paid membership reminder three calendar days before expiration. Consent/profile changes refresh only that member's birthday and active periods. Cancellation and changed periods cancel pending, claimed or queued tasks. Confirmed paid consecutive renewals also cancel the prior plan's pending reminder, including an approved switch to a different plan. Creation and execution both recheck renewal eligibility, so a later profile refresh cannot revive an obsolete reminder.

The dispatcher claims at most 50 tasks per explicit invocation (default 20). Its indexed due query uses `FOR UPDATE SKIP LOCKED`, a claim token, a two-minute lease and bounded retries. A transaction creates or reuses an outbox entry and links the task atomically. Existing outbox entries are read without an unnecessary conflict update. The existing sender checks `isDeliveryCurrent` immediately before delivery; cancellation does not rewrite a completed or ambiguous outbox send.

Birthday/reminder processing and delivery completion serialize through the member row before the task row. Expiry reconciliation locks the subscription before its task, matching activation. Cancellation changes task rows only, avoiding an inverted task/outbox lock order with delivery callbacks.

Only signed Meta `delivered` or `read` confirmation completes a birthday delivery and creates the following year's task. `SENT` and `UNKNOWN` do not count as confirmed delivery. Failed or suppressed delivery does not create the following year automatically. Duplicate callbacks cannot create duplicate future occurrences. Existing unlinked legacy birthday outbox entries for the same member/year are reused during cutover.

If a send confirms after its birthday task was cancelled by a profile edit, the cancellation remains in history and the member's future task is reconciled against the actual delivered year. Any later pending greeting in that same year is cancelled and replaced with the current birthday in the following year. A later conclusive delivery can also reconcile a previously failed or suppressed task. Delivery callbacks serialize by Meta message ID and select one established outbox owner, rather than updating multiple rows through conflicting callback identifiers.

An earlier birthday send in `SENDING`, unconfirmed `SENT` or `UNKNOWN` suppresses any later automatic greeting in the same business year until its outcome is reconciled. An unchanged birthday does not gain next-year recurrence from an unconfirmed send or an unrelated profile refresh. An explicitly changed birthday can create its new next-year occurrence when the prior task snapshot proves the date changed. Legacy ambiguous sends have no birthday snapshot, so they require reconciliation. Confirmed legacy birthday delivery also schedules its following occurrence even when no prior task is linked.

At execution, current account/archive status, normalized destination, phone-bound consent, birthday snapshot, subscription dates, paid renewal and configured templates are checked again. A missed birthday or reminder date is suppressed rather than sent on an unrelated later date. Expiry reconciliation can run late safely and emits the existing deduplicated expiry notification.

## Activation and bounded bootstrap

External scheduling was explicitly deferred by the user after removing the legacy code. No external scheduler, backend clock or automatic recovery sweep is configured. Prisma Compute can sleep between requests. The authenticated admin dispatcher is a manual operational tool, not a reliable future wake-up mechanism.

The current admin routes retain the admin audience, role, CSRF and rate-limit guards:

- `POST /api/v1/admin/whatsapp/tasks/bootstrap`: optional `limit` from 1 to 100 and optional UUID `afterId`; creates future occurrences in keyset pages when the task flag is enabled.
- `POST /api/v1/admin/whatsapp/tasks/dispatch`: optional `limit` from 1 to 50, default 20; processes due tasks once when the task flag is enabled.
- `POST /api/v1/admin/whatsapp/events/process`: optional `inboxLimit` from 1 to 50, default 20, and `outboxLimit` from 1 to 20, default 3; explicitly processes a bounded inbox batch and then an outbox batch. Each stage has a 15-second budget. This also provides manual recovery for interrupted or retryable WhatsApp work.

Fresh signed webhook events and newly queued messages still trigger bounded event processing. Persisted inbox/outbox retries can be processed by a later event or explicit manual processing. Future business tasks require explicit manual due dispatch while external scheduling is deferred. The historical `job_locks` table remains inert in the database; this cleanup removes its runtime users without a schema migration.

The generated migration is `migrations/app/20261110T1408_event_driven_automation`. It chains from the existing contact-directory contract `59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9` to `d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2`. Its 11 operations are additive: the task table with checks, the nullable paid-period snapshot, two unique constraints, four indexes (including partial due/expired-lease indexes) and three foreign keys. It was generated offline and independently checked against all seven graph-package hashes.

Following explicit database-application authorization, the full historical graph was replayed on a fresh disposable localhost database, followed by this exact additive edge; strict verification passed and all prior witness-table row hashes were preserved. After saving and validating a PostgreSQL custom-format backup, the same 11 operations were applied to development `localhost:5433/ladies_gym` on November 10, 2026. All 38 existing public-table row counts and hashes were unchanged, the new task table remained empty, and the new paid-period snapshot was null on every existing subscription. Strict verification passed at the target hash and the development `db` ref was advanced to that hash. The retained backup and machine-readable release evidence are recorded in `.automation-migration-checks/local-verified.json`. Production application has its separate guarded preflight, backup and verification record.

Production application also completed on November 10, 2026 at **15:34:56 UTC / 17:34:56 Asia/Beirut**, using the authorized `.env.production.local` destination. Its source marker/schema were strictly verified, and a retained 248,990-byte production custom archive was locally restored before application. The local rehearsal excluded only the unavailable hosted `prisma_postgres` extension and its comment; all application objects/data and Prisma metadata were retained, with strict source-contract verification passing. Production ran only this exact 11-operation edge. Strict target verification and migration status passed, all 38 existing public-table counts/hashes were unchanged, the task table was empty, and `/health` plus `/ready` returned healthy HTTP 200 JSON. Evidence is retained under `.automation-migration-checks/production-applied.json` and `.automation-migration-checks/production-backup.json`; private recovery archives/manifests are retained under `backups/` and ignored by Git. No application was deployed, no environment value changed, and no production task bootstrap/dispatch was invoked.

The schema prerequisite is now satisfied in both databases. The new application reads `paid_period_starts_at` for access and display even while task scheduling is disabled.

Existing members need a one-time explicit bootstrap because disabled hooks did not create future tasks. `AutomationService.bootstrapMembers(limit, afterId)` uses an ordered UUID keyset page, visits at most 100 members per call, and refreshes each member in a separate transaction. It returns `{ visited, nextAfterId, hasMore }`. Pass `nextAfterId` to the next call while `hasMore` is true. Restarting from a null cursor is idempotent. Bootstrap registers no recurring scan and must not run on startup or as a daily job.

Future automatic activation, when separately requested:

1. Review the completed development/production additive migration verification, then deploy the reviewed application through the separately authorized release process.
2. Select and verify an external wake-up trigger and durable delivery recovery. That infrastructure is deferred and is not part of the current cleanup.
3. Enable task cutover in a controlled window, run all bounded bootstrap pages, and confirm expected birthday/reminder/expiry coverage before relying on unattended execution.
4. Invoke a bounded due dispatch and verify outbox delivery callbacks create the next birthday occurrence. The legacy jobs have already been removed.

The manual bootstrap and dispatcher are disabled by default and were not executed against development or production data during implementation.

## Historical implementation verification

The original task implementation's focused unit coverage verified DST transitions, the existing leap-day policy, full expiration dates for legacy midnight records, exact midnight versus late purchases, preserved renewal duration, consent and existing search behavior. Its integration coverage ran real PostgreSQL queries in a generated disposable schema on a `localhost` test database, then dropped that schema and closed its pools. It verified event idempotency, concurrent claims, legacy outbox reuse, delivered/read recurrence, failed/SENT/UNKNOWN behavior, profile-edit versus delivery locking, cancellation, retry leases, bounded batches, paid consecutive renewal suppression, bootstrap pagination/restart and disabled zero-query behavior. It also exercised the durable sender with mocked Meta/connection credentials: legacy/new midnight reminders, callback transaction rollback, conflicting parallel message ownership and delayed birthday delivery after cancellation. These are retained implementation results, not a claim that an external trigger or unattended recovery has been verified.
