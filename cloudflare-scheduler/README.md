# Cloudflare automation wakeups

This isolated Worker keeps one SQLite Durable Object alarm for the existing PostgreSQL automation system. PostgreSQL owns tasks, claims, retries, business eligibility and WhatsApp delivery. Cloudflare stores only the next alarm, cooldown, failure count and operational timestamps. It never receives member details, message content, Meta credentials or task records.

## Execution

```mermaid
sequenceDiagram
    participant B as NestJS backend
    participant P as PostgreSQL
    participant W as Worker and singleton Durable Object
    B->>P: Commit business change and task state
    B->>W: Signed POST /sync with {}
    W->>W: Persist near-term refresh alarm
    W-->>B: 202 accepted
    W->>B: Alarm: signed GET schedule
    B->>P: Read earliest actionable work
    B-->>W: enabled and nextWakeAt
    opt Work is due
        W->>B: Signed POST dispatch with {}
        B->>P: Existing bounded claims, processing and outbox
        B-->>W: Authoritative nextWakeAt
    end
    W->>W: Set next alarm or remove idle alarm
    Note over W,B: Five-minute Cron reconciles the alarm after missed notifications
```

`POST /sync` takes no task timestamp. It durably sets a refresh alarm before acknowledging, normally for one second later. The alarm obtains the current schedule from the backend. This small difference from synchronous refresh avoids waiting for a sleeping Prisma Compute instance inside the backend's eight-second notification request. Cloudflare HTTP background `waitUntil` only extends execution for thirty seconds, so it is not used as the durability guarantee.

All schedule reads and dispatches are serialized in the singleton. Late notifications obtain a fresh authoritative response; they cannot replace a newer alarm with their own stale timestamp. Notifications during a long callback can wait for that callback and time out at the sender; the persisted database task and five-minute reconciliation remain the recovery path. No database transaction is held by this Worker.

Before dispatching, an alarm rechecks the authoritative schedule. A duplicate alarm may produce another authenticated request, but only PostgreSQL claims and the existing outbox determine whether work can execute or whether a message was delivered. A successful callback never marks a message delivered in Cloudflare.

The callback timeout is fifty seconds per request, covering backend bounded execution and a Compute cold start. A due alarm performs at most one schedule read and one bounded dispatch. It then persists the next alarm. Empty work removes the alarm; five-minute Cron remains active to catch a database commit whose notification failed.

Callback failures, invalid responses, configuration errors and timeouts schedule another alarm at 60, 120, 240 and then at most 300 seconds, with up to 20% jitter capped at 300 seconds. Explicit persisted retries continue beyond Cloudflare's six automatic alarm retries. Cloudflare's own retries still cover an interrupted handler or failed storage operation. Neither notifications nor reconciliation shorten a persisted failure cooldown or an explicit backend `retryNotBefore` cooldown (up to sixty seconds). An ordinary future `nextWakeAt` never imposes a cooldown, so newly due work can move the alarm earlier.

Reconciliation only refreshes the alarm; it never directly dispatches. A missed registration is normally recovered within five minutes plus backend availability and the one-second alarm floor. An outage, free-limit exhaustion or ongoing cooldown can extend that delay. There is no exact-once or exact-second guarantee.

## Authentication and routes

Both directions use separate secrets, each at least thirty-two UTF-8 bytes, and HMAC-SHA256:

```text
timestamp + "\n" + METHOD + "\n" + exactPath + "\n" + lowercaseHex(SHA256(rawBody))
```

`X-Scheduler-Timestamp` is a ten-digit Unix-seconds timestamp. `X-Scheduler-Signature` is lowercase hexadecimal. The receiver checks a five-minute clock/replay window and uses cryptographic signature verification. Replaying an otherwise valid notification within that window is harmless. Backend database claims and idempotency handle duplicate dispatch. Query strings, alternate paths and extra request content are rejected.

| Direction                   | Method and path                             | Exact raw body |
| --------------------------- | ------------------------------------------- | -------------- |
| Backend to Worker           | `POST /sync`                                | `{}`           |
| Operational check to Worker | `GET /status`                               | empty          |
| Worker to backend           | `GET /api/v1/internal/automation/schedule`  | empty          |
| Worker to backend           | `POST /api/v1/internal/automation/dispatch` | `{}`           |

`GET /health` is public and returns only liveness and the local enabled flag. It makes no backend request. `/status` requires the synchronization secret and returns the current alarm, cooldown, last successful synchronization/dispatch and safe failure code. Internal Durable Object `/notify` and `/reconcile` routes have no public Worker route. Only this Worker's namespace binding can access them. No CORS access or arbitrary proxy route is provided.

Workers observability is enabled for explicit sanitized completion and failure logs. Automatic invocation logs are disabled so request/header data is not captured by this configuration. Normal logs contain only the event name, alarm/dispatch timestamps and enumerated failure codes; the account dashboard supplies usage/error metrics. The backend operational endpoint provides task, lease and outbox counts separately.

The backend origin is configuration, never request input. It must be an HTTPS origin without credentials, path, query or fragment. The sole local exception is `http://localhost:<port>`. Redirects are rejected. Response bodies are limited to 16 KiB; unread error and invalid-content-type bodies are cancelled to release the outgoing connection. Only scheduling fields are consumed, including `enabled`, a valid UTC `nextWakeAt`, and an optional UTC `retryNotBefore`. Error logs use fixed fields/codes and never include upstream body text or secrets.

## Configuration

| Name                        | Location                                    | Purpose                                                                      |
| --------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------- |
| `SCHEDULER_SYNC_SECRET`     | Cloudflare Worker secret and backend secret | Authenticate backend notifications and operational status                    |
| `SCHEDULER_CALLBACK_SECRET` | Cloudflare Worker secret and backend secret | Authenticate Worker schedule/dispatch calls                                  |
| `BACKEND_BASE_URL`          | Worker variable                             | Backend origin, without `/api/v1`                                            |
| `SCHEDULER_ENABLED`         | Worker variable                             | `true` activates cron callbacks and alarms; anything else disables execution |
| `SCHEDULER`                 | Durable Object binding                      | Singleton `GymScheduler` class using SQLite storage                          |
| `AUTOMATION_SCHEDULER_ENABLED` | Backend variable                        | Enables external synchronization and the signed schedule/dispatch lifecycle |
| `CLOUDFLARE_SCHEDULER_URL`   | Backend variable                            | Deployed Worker HTTPS origin, without `/sync`                                |

Both backend business flags, `AUTOMATION_TASKS_ENABLED` and `WHATSAPP_AUTOMATIONS_ENABLED`, remain `false` for local implementation and release review. The backend also requires the two directional secrets to be distinct when its external scheduler is enabled.

The checked-in Wrangler configuration initially uses `SCHEDULER_ENABLED=false`. Switching it to true is a release action after verifying the backend origin and matching secrets. `AUTOMATION_TASKS_ENABLED` and `WHATSAPP_AUTOMATIONS_ENABLED` remain backend business controls; a Worker wakeup does not bypass them.

The `v1` Wrangler migration declares a new SQLite Durable Object class. It is Cloudflare resource metadata only and does not change the gym PostgreSQL schema. Do not change the singleton name (`singleton`), class name or Worker name during routine updates, as these identify persistent alarm state.

Use platform secrets for deployment. `.dev.vars` is ignored and is solely for local development. A private credentials text file requested by the account owner must remain outside tracked source. A Cloudflare deployment API token is a local/operator credential and must not be deployed as a Worker secret.

## Free-plan assessment

Checked against official documentation on November 12, 2026:

| Allowance                                 | Workers Free                      |
| ----------------------------------------- | --------------------------------- |
| Worker requests                           | 100,000/day                       |
| Worker HTTP/Cron CPU                      | 10 ms per invocation              |
| Worker memory                             | 128 MB                            |
| Cron triggers                             | 5 per account; this Worker uses 1 |
| Durable Object requests, including alarms | 100,000/day                       |
| Durable Object duration                   | 13,000 GB-seconds/day             |
| SQLite row reads                          | 5 million/day                     |
| SQLite row writes, including `setAlarm`   | 100,000/day                       |
| SQLite storage                            | 5 GB/account                      |

SQLite Durable Objects are available on Free. Exceeding a Free allowance rejects further operations of that type; it does not automatically purchase paid usage. Daily allowances reset at 00:00 UTC. The Durable Object documentation specifies thirty seconds of active CPU by default; network waiting is distinct from CPU. Alarm and Cron handlers have a fifteen-minute wall-time limit. The thin public Worker performs only bounded authentication/routing; processing occurs in the Durable Object and backend.

The earlier alarms overview mentions three Cron triggers while the current limits table and account dashboard specify five per Free account; deployment should use the current account quota. This design consumes only one.

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [alarm behavior](https://developers.cloudflare.com/durable-objects/api/alarms/).

Five-minute reconciliation produces 288 Worker Cron invocations and 288 Durable Object requests per day. As an illustrative scenario, 100 successful change notifications plus 100 alarm executions would total approximately 488 Durable Object invocations/day, plus status checks and retries. Each synchronization/alarm normally reads one small state entry and writes that entry plus an alarm change, giving roughly 1,000 writes/day in that scenario. State size is one small operational record, independent of member count. These are arithmetic estimates, not measured production usage or a guaranteed workload ceiling.

For that scenario, the backend receives 288 reconciliation reads plus 100 alarm reads and up to 100 dispatches: 488 callbacks/day. At 128 MB, a conservative fifty seconds for every callback is approximately 3,123 GB-seconds, below the daily duration allowance. Typical responses should be shorter. Retries and other Workers/Durable Objects share account allowances, so the actual dashboard must be checked during rollout. Earlier November 12 setup recorded the selected account as Free with zero prior Worker requests; this continuation did not recheck account usage. These free limits do not make Prisma database operations free: every reconciliation reads the backend schedule, and actual processing consumes its normal database work.

## Local checks

```text
npm ci
npm run typecheck
npm test
npm run build
npm run test:runtime
```

`build` is a Wrangler dry-run and does not deploy. Native tests cover signatures, protocol interoperability, clocks, persistence, concurrency, retry exhaustion, cold-start timeouts, missed registration, no work, duplicate alarms and data minimization. Runtime tests use actual Miniflare/workerd with SQLite, a localhost mock backend and test-only secrets. They append a test-only subclass to the in-memory compiled source to invoke alarms and inspect SQLite; that subclass is never part of the deployment bundle. Tests dispose of workerd and close the localhost backend in `finally`. No live Cloudflare or production credentials are used.

For manual local development, copy `.dev.vars.example` to `.dev.vars`, set matching backend test secrets, then run `npm run dev`. Use localhost only and stop the server when finished. Generated build/runtime files are ignored and can be removed after checks.

In a restricted Windows workspace, Wrangler may try to create its config/log directory under the user's AppData folder. A local dry-run can keep those writes inside the ignored project directory instead:

```powershell
$env:XDG_CONFIG_HOME = Join-Path (Get-Location) '.wrangler/config'
$env:WRANGLER_LOG_PATH = Join-Path (Get-Location) '.wrangler/logs'
$env:WRANGLER_SEND_METRICS = 'false'
npm run build
```

The November 12 continuation passed 35 native tests, 11 workerd runtime tests (10 subtests and their parent), TypeScript checking and the Wrangler dry-run. Both the full and production-only Worker dependency audits reported zero findings. The dry-run bundle was 13.42 KiB, 3.96 KiB gzip. Runtime tests used the freshly rebuilt bundle. These checks validate local behavior; deployment, actual Free CPU usage, account capacity and end-to-end production delivery remain release checks.

## Release sequence

1. Confirm Workers Free and account capacity; never enable a paid plan for this scheduler.
2. Review and release the backend machine endpoints, task lifecycle and matching runtime secrets, preserving `AUTOMATION_TASKS_ENABLED=false` and `WHATSAPP_AUTOMATIONS_ENABLED=false` until a separate controlled activation is approved.
3. Configure the two Worker secrets, backend origin and SQLite binding. Deploy the reviewed Worker to the selected Free account initially with `SCHEDULER_ENABLED=false`. Configure the backend's `CLOUDFLARE_SCHEDULER_URL` to the actual Worker origin.
4. Verify public health and signed operational status. Confirm an authenticated schedule read succeeds before customer-facing activation. A missing backend endpoint or wrong secret yields bounded retry errors until corrected.
5. Use the existing explicit backend member bootstrap as required; do not run bootstrap as Cron or on every startup.
6. During the separate controlled release, enable external scheduling and approved business flags in the agreed order, then verify the first reconciliation, alarm and backend/outbox outcome. Watch actual account usage, oldest due work, retry counts and failed outbox work. The backend delivery callback remains authoritative for delivery.

Cron changes can take up to fifteen minutes to propagate initially. The five-minute missed-notification recovery expectation applies after the trigger is active and the backend is available. No Worker deployment or account/secret mutation is performed by the local checks above.

Disabling the Worker flag stops cron backend calls; the next existing alarm/notification clears its alarm. Stop or disable customer-facing automation using backend business flags when required. Retain PostgreSQL tasks for later recovery. No member data should be deleted as part of disabling this wakeup service.
