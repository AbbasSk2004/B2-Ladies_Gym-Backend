# Ladies Gym — Backend

The authoritative backend for the ladies gym: **NestJS + PostgreSQL + Prisma**.

It replaces the frontend's in-browser `localStorage` stores and mock repositories,
which were built as an explicit seam for exactly this swap.

The architectural baseline is the read-only audit in
`../b2-ladies-gym-backend-audit.html`. Where this implementation departs from it,
or from the implementation brief, the reason is recorded in a comment at the
point of departure and summarised under [Decisions](#decisions).

---

## Status

| Phase | Scope | State |
|-------|-------|-------|
| 1 | Foundation: config, Prisma, validation, security middleware, error contract, health | **done, running** |
| 2 | Schema, migrations, invariants, seed | **done, applied** |
| 3 | Auth: signup, login, logout, sessions, guards, CSRF, rate limits, password reset | **done, tested** |
| 4 | Members, catalogue, memberships, snapshots, renewal, expiry decisions and manual future tasks | **done, tested — external scheduling deferred** |
| 5 | Payments: attempts, idempotency, Whish, webhooks, reconciliation | **done, tested — Whish adapter deferred** |
| 6 | Classes, enrolment, entitlement, capacity, coach decisions | **done, tested** |
| 7 | Attendance, lockers | **done, tested** |
| 8 | Programs, progress, notifications endpoints | **done, tested** |
| 9 | CMS, reviews, opening hours | not started |
| 10 | Frontend seam swap | not started |
| 11 | End-to-end verification | not started |

**Historical foundation verification: 303 tests (93 unit + 210 integration), 17 suites.** This count predates later features and the November 10 legacy-job removal. Run `npm test`. The integration suites share one
database, so run them serially: `npx jest --runInBand` (`npm run test:integration`).

The November 10 cleanup removed backend cron jobs, polling recovery,
`JOBS_ENABLED` and the lifetime Prisma Compute guard. External scheduling is
explicitly deferred. `AUTOMATION_TASKS_ENABLED` defaults to `false`; its future
task records do not execute themselves. Bounded bootstrap and due dispatch are
manual admin operations. Fresh WhatsApp events still trigger processing, and
`POST /api/v1/admin/whatsapp/events/process` provides bounded manual inbox/outbox
recovery. The historical `job_locks` table is retained inert without a schema
migration. See [task execution and manual operations](docs/event-driven-automation.md).

### The class lifecycle, corrected

Four concepts that were one status are now four:

| Concept | Where it lives |
|---------|----------------|
| Does she hold a place? | `class_enrollments.status` — `ACCEPTED`, or `CANCELLED`/`ATTENDED`/`NO_SHOW` |
| Will the class run? | `class_sessions.status` — `OPEN` → `CONFIRMED`/`CANCELLED`/`COMPLETED` |
| Does she owe, and has she paid? | `payments.status`, raised only once the class is confirmed |
| Did she turn up? | `class_enrollments.status = 'ATTENDED'`, written only by reception at the door |

Reserving a place *is* the acceptance, so a live place is `ACCEPTED` regardless of
who pays for it. `coveredByPlan` records who pays and never touches the status —
previously a plan-covered place was written `CONFIRMED` at the instant it was
reserved, which claimed the coach had confirmed a class that had not been
confirmed. Confirming a class now raises the fees and nothing else.

`PENDING`, `APPROVED` and `CONFIRMED` were removed from `EnrollmentStatus` by
`20261009120000_enrollment_lifecycle`, which maps any legacy row in one of them
to `ACCEPTED` — the single fact all three shared. `CANCELLED`, `ATTENDED` and
`NO_SHOW` are carried across unchanged, and the migration is atomic.

| Suite | Covers |
|-------|--------|
| `invariants.int.spec.ts` | Every partial index and CHECK constraint, by attempting the illegal write *and* asserting the named index exists in the catalogue |
| `password-reset.int.spec.ts` | The email/no-email rule, single use, session invalidation, code supersession, hashing at rest |
| `ratelimit.int.spec.ts` | 429 + `Retry-After`, CSRF header enforcement, DTO whitelist |
| `memberships.int.spec.ts` | Snapshot immutability, renewal chaining, expiry idempotency, cash settlement, authorization |
| `admin-password.unit.spec.ts` | Production bootstrap rejects known defaults and weak secrets |
| `payments.int.spec.ts` | Signed settlement, webhook replay, forged and tampered signatures, amount/currency mismatch, attempt retry, idempotency, reconciliation both directions |
| `payments.unit.spec.ts` | Signature verification (constant-time, raw bytes, malformed input), amount comparison incl. large exponent-0 values, the mock provider's status mapping |
| `classes.int.spec.ts` | The §33 flow end to end, price precedence, snapshot authority, allowance cycle, capacity race, duplicates, eligibility reasons, session lifecycle, online class payment, explicit completion |
| `class-decision.unit.spec.ts` | The coach recommendation at every boundary, and that it recommends nothing unless the session is open |
| `attendance.int.spec.ts` | Active-plan admission, time validation, Beirut history filtering, atomic locker swaps/releases, visit edit/delete, and class admission |
| `phase8.int.spec.ts` | The programme, the daily weigh-in and the notification feed: every write scoped to the caller, a foreign id indistinguishable from a missing one, and the two places the database — not the service — decides the outcome |

### Verified behaviours worth knowing

- **A plan edit cannot rewrite history.** Changing a plan's duration or price
  after a member has bought it leaves that subscription's snapshot untouched,
  and activation uses the snapshot — proved by editing the plan *between*
  purchase and activation.
- **Renewals chain, not overlap.** A renewal starts where the current period
  ends, and the previous subscription is expired first — the partial unique
  index makes the reverse order impossible.
- **Access follows the purchased period.** `isLapsed` and `isExpiringSoon` are
  derived on every read, so membership access and display remain correct while
  future task execution is deferred.
- **Manual task dispatch is re-runnable.** Task claims, conditional state changes
  and database notification uniqueness prevent duplicate completion effects.
- **Member id never comes from the request.** Member-scoped routes resolve it
  from the session; sending a `memberId` is rejected 422 by the whitelist.
- **A signed webhook saying "paid" is not enough.** The provider's own status
  lookup must agree, and both its amount and currency must match the stored
  obligation. Forged, tampered, under-stated and wrong-currency callbacks all
  leave the payment `PENDING` — asserted individually.
- **A replayed webhook is harmless.** Twice with the same event id is one
  settlement and one audit entry; twice under different event ids is caught by
  the guarded payment update instead. Both are tested, because the two defences
  cover different failures.
- **Money is never parsed as a float.** Amounts cross every boundary as strings
  or `bigint`; a test covers a value above `Number.MAX_SAFE_INTEGER`.
- **A reconciliation repair cannot be laxer than the live path.** The amount and
  currency comparison is one exported function used by the webhook handler and
  the targeted admin reconciliation path, so the two cannot drift apart.
- **A class place is confirmed by whichever way it was paid for.** Cash at the
  desk and a verified online payment converge on the same `PaymentSettled`
  subscribers in the settlement transaction. A failed subscriber rolls back
  settlement, and targeted reconciliation can repair a known historical gap.
- **Capacity survives concurrency.** Two members requesting the last place at the
  same moment get one `201` and one `409`, proved under a session row lock rather
  than a count.
- **A plan edit cannot reprice an existing member's class.** Pricing reads the
  subscription snapshot, and a test edits the plan between purchase and booking
  to prove it.
- **A draft class is a 404**, not a hidden row — the filter is in the query, not
  the view.
- **One key goes to one member under a race.** Two receptionists taking key 14 at
  the same moment get one `201` and one `409`. The row lock serialises them; the
  partial unique index on `locker_assignments` is the backstop.
- **A failed check-in leaves nothing behind.** If the key is gone, the visit is
  rolled back with it. The frontend assigned the key first, against an attendance
  id it had not written yet.
- **A key's history survives its release.** Key 14 held by Rita from 10:02 to
  11:30 and by Nadia after that is two rows, both readable; the frontend's
  `releaseLockerRow` nulled the holder, the time and the visit, so the answer was
  gone.
- **`IN_USE` cannot be stored, only derived.** A key that is with a member is
  `IN_USE` because an open assignment says so, and it cannot be withdrawn from
  service or asked for through an endpoint while that is true.
- **A visit holds one key.** Assigning a second is refused; the frontend
  overwrote the visit's key and orphaned the first one, still marked in use.
- **The clock never marks anyone present, and never absent.** A class completing
  writes nothing at all; `ATTENDED` is set by reception at the door and `NO_SHOW`
  by no code path (Q16).
- **Reserving a place is immediate, and the seat is real.** There is no approval
  queue; `enrolledCount` is the number of people holding places, and a class below
  its minimum cannot be confirmed.
- **The fee exists only once the class is confirmed.** An accepted place with no
  payment row is not unpaid — it is a class nobody has decided will run. A
  plan-covered place never gets an obligation, not even a zero-value one.
- **One included place cannot be spent twice.** Bookings for two *different*
  classes at the same moment both hold the session row for their own class, so the
  subscription row is what serialises the allowance; there is a test that books
  two classes at once against an allowance of one.

---

## Getting started

```bash
npm install
cp .env.example .env          # then fill in ADMIN_PASSWORD and the secrets
npm run contract:emit         # emits prisma/contract.json etc. (ORM 8: `prisma generate` is gone)
npm run db:update             # creates the schema from the contract and applies the invariants
npm run db:seed
npm run start:dev
```

Health: `GET /health` (liveness, no database) · `GET /ready` (readiness, checks the database).

Everything else is under `/api/v1`.

### Local database

```bash
docker run -d --name gym-postgres \
  -e POSTGRES_USER=gym -e POSTGRES_PASSWORD=gym -e POSTGRES_DB=ladies_gym \
  -p 5432:5432 postgres:17-alpine
```

---

## Architecture

```
src/
  core/            cross-cutting, no domain knowledge
    config/        validated environment → a frozen typed object
    prisma/        the single PrismaClient, transaction and lock helpers
    errors/        error vocabulary, AppError, constraint registry, global filter
    http/          request id, validation factory
    health/        liveness + readiness
  domain/          one module per concern (added per phase)
  providers/       outbound integrations (payments, mail, media)
  contracts/       request DTOs and response views
```

**Dependency direction.** Domain modules may depend on `core/` and `providers/`.
They depend on each other only along stated edges. The one edge worth naming is
`payments ↔ memberships`: a settled payment activates a subscription, and
requesting a membership creates a payment. That cycle is broken by having
`payments` own settlement and emit a `PaymentSettled` event that `memberships`
and `enrollments` subscribe to.

**Repositories.** Prisma is already a typed data-access layer, so most services
inject `PrismaService` directly. A repository class is added only where the query
is subtle enough to isolate — so far exactly one, `LockerRepository`, which holds
"take this key if it is free" because both the locker board and the check-in
transaction reach it and they must not disagree about what *free* means. Wrapping
every entity for symmetry would be ceremony, not architecture.

> **Do not use `PrismaService.client`.** It reads as `undefined` at runtime.
> Prisma's client is a Proxy whose target carries its own `client` property,
> which shadows the getter defined on the class — so the helper has never worked,
> and reading a model off it throws inside a request. Inject `PrismaService` and
> read models off it directly, as every other service does. Code that needs the
> *type* `Prisma.TransactionClient` can pass `PrismaService` itself; it has every
> member that type requires.

---

## Decisions

### Roles are `ADMIN` and `MEMBER`, nothing else

The frontend's `OWNER | COACH | RECEPTIONIST` and the portal's `COACH` are not
carried over. There is no role matrix and no staff management.

> **Known limitation.** The approved decision is a *single shared admin account*.
> `audit_log.actorId` is therefore the same value for every administrative
> action, and the audit log cannot answer "who marked this cash paid". The column
> exists and is populated; do not mistake its presence for accountability.
> Per-person `ADMIN` accounts with identical permissions would restore it without
> introducing a role matrix.

### One person, one row — no nullable `members.userId`

The audit found two disjoint member models. This schema makes `users` the anchor
for every person and `members` a strict 1:1 extension of a `MEMBER` user.

A member created by the desk gets a `users` row, a `members` row and an Argon2id
`credentials` row in one transaction, through the same account service as portal
signup. The desk supplies the password; creation never issues a member session
or changes the administrator's session. `hasLogin: false` identifies legacy
records only.

The brief asked whether a nullable `userId` is needed during the transition. It
is not, and a nullable FK is exactly what would permit the duplicate identities
the brief forbids. This is a deliberate deviation, recorded here.

### Member identity uniqueness

Signup, admin creation, admin edits and member profile edits share normalization
and uniqueness checks. Name parts are trimmed, internal whitespace is collapsed,
and the display name is derived from all three parts. `users_member_name_key`
enforces the case-insensitive three-part tuple for all MEMBER accounts, including
archived accounts. `users_phone_normalized_key` enforces canonical phone identity;
`71 234 567`, `0096171234567` and `+96171234567` identify the same number.

Conflicts return HTTP 409 with `MEMBER_NAME_ALREADY_USED` or `PHONE_ALREADY_USED`.
Signup never claims an existing account by phone, including legacy records.

`npx tsx scripts/member-identity-maintenance.ts` audits local duplicates.
`--production` audits production read-only. `--apply` is restricted to the local
`ladies_gym` database: it saves an ignored backup under `.member-backups/`, merges
duplicates and relinks history in one transaction. Conflicting history constraints
abort the transaction. The retained account keeps its password and phone, and the
former phone is recorded in its staff note. Unknown name parts are reported for
staff correction. Apply the Prisma contract migration after cleanup.

### Account status lives on `users` only

The brief listed `status` on both `users` and `members`. Two copies of one fact
drift apart, so it is defined once. Because every member has a user row, it
applies uniformly.

### Money is integer minor units plus an explicit currency

`amountMinor` is `BigInt`; the scale comes from `Currency.exponent` (USD = 2, so
$55 is `5500`; LBP = 0, so 400,000 L.L. is `400000`).

This makes the audit's confirmed bug — the dashboard summing a 400,000 L.L. pass
and a $55 plan into `400,055` — **structurally impossible**: two amounts in
different currencies cannot be added without an explicit exponent lookup, so
every aggregate is necessarily `GROUP BY currency`.

`usdEquivalentDisplay` on a plan is a **label only**. It never enters a total and
is never a transaction amount. The frontend's `"L.L."` is a display string and is
rejected by the foreign key to `currencies`; the stored code is `LBP`.

### Error codes reuse the frontend's vocabulary

The brief proposed `RESOURCE_NOT_FOUND` and `ACCOUNT_INVALID_CREDENTIALS`. Those
names are not used, because the brief also requires consistency with the existing
project and the frontend's `NOT_FOUND` and `INVALID_CREDENTIALS` are already
wired into shipped bilingual copy (`lib/portal/copy.ts`, `lib/admin/copy.ts`).
Renaming them would force edits to both dictionaries for no gain.

### Two subscription indexes, not one

Renewals are supported: a member may request a new period while the current one
is running. A single "at most one open subscription" index would make that
impossible, so there are two partial indexes: at most one `ACTIVE` subscription
per member and plan, and at most one pending request per member. Activation
expires the current row for the same plan before setting the renewal active, in
one transaction. Different plans may remain active together.

### Documented assumptions — answers not yet provided

| Ref | Question | Assumption built on |
|-----|----------|---------------------|
| Q8 | Two workout days on one weekday | Allowed; matches current UI |
| Q9 | API vs frontend topology | Same-site, `SameSite=Lax`. Config change later, not schema |
| Q12 | Two open subscriptions per member | One active + one pending (see above) |
| Q16 | Auto-complete classes / `NO_SHOW` | Auto-complete after end time, recording nothing about anybody; `ATTENDED` is written at the door; `NO_SHOW` never set by any code path |
| Q17 | Entitlement cycle boundary | Bounded by `[startsAt, endsAt)` — fixes the audit's unbounded counter |

### Class price

The brief fixes the per-visit price at **400,000 LBP** and explicitly retires the
mock frontend's hardcoded `$8` per-class value. For plans that are
`PAY_PER_CLASS`, the session's own price applies; seeded sessions use
**400,000 LBP**, consistent with the per-visit plan covering "Class OR Weights".

### Email is optional; reset needs an email

A member can hold a complete account with no email. Password reset is an **email
OTP** (as instructed — not a reset link), and works only when an email is on the
account.

> **Operational consequence.** A member with no email who forgets her password
> has **no self-service recovery**. The desk would have to recreate her, which
> orphans her payment and attendance history. An admin-triggered reset remains a
> small additive change if this becomes a problem.

---

## The invariants migration

`prisma/migrations/*_invariants/migration.sql` is hand-written. It holds the
guarantees Prisma's schema language cannot express:

- **Partial unique indexes** — a locker key held by at most one member, one open
  visit per member, one live place per member per session, one active opening
  schedule.
- **CHECK constraints** — non-negative money, a payment's purpose matching its
  link, capacity ordering, deadline before start, birth-date exclusivity,
  localized-text shape.
- **Append-only enforcement** — `audit_log` rejects UPDATE and DELETE via trigger.

**Two rules for anyone touching this:**

1. **Never run `prisma db pull`.** It rewrites `schema.prisma` from the live
   database and silently discards everything above.
2. Every index name is mirrored in `src/core/errors/db-constraints.ts` so a
   violation maps to a domain error. `test/invariants.int.spec.ts` asserts each
   one still exists by attempting the illegal write. A dropped partial index
   produces no error and no symptom until two people act at once.

---

## Transactions

The rule that matters applies to every atomic operation:

> **No transaction ever contains a network call.** Provider requests happen
> before or after, never inside. A transaction held open across a Whish round
> trip would serialise every other writer behind one slow HTTP call.

| Operation | Inside the transaction |
|-----------|------------------------|
| Sign-up | user + member + credential + link |
| Membership activation | payment state + subscription + superseded periods + audit |
| Class enrolment | row lock on session + capacity + enrolment + payment obligation |
| Cash settlement | guarded payment update + downstream activation + audit |
| Online settlement | payment event + guarded payment update + attempt close + subscribed membership/class effects + audit |
| Taking a class place | session row lock + eligibility + capacity count + enrollment + obligation |
| Check-in / check-out | attendance + locker assignment / release |

Online settlement and its subscribed entitlement effects commit in the same
transaction. Subscriber failure rolls the settlement back, so callback retry
can safely repeat the operation.

---

## Payments

### Nothing settles on the client's word

A payment becomes `PAID` for exactly two reasons, and neither of them is
anything a browser or an unverified request can assert:

```
webhook arrives
  → verify signature over the RAW BYTES        (not the parsed body)
  → dedupe on (provider, providerEventId)      UNIQUE index decides, not a SELECT
  → load the obligation from OUR database
  → ask the provider (verify) — a claim is not proof
  → compare provider amount + currency with stored amount + currency
  → one short transaction: event, payment, attempt, subscribed business effects, audit
```

Three rules hold everywhere:

- **The stored obligation is authoritative.** Amount and currency are written
  once, from the plan snapshot at request time. A provider's figures are only
  ever *compared*. Nothing on the request path reads an amount, a currency or a
  status from the client — and `InitiatePaymentDto` has no field for them, so
  `forbidNonWhitelisted` rejects any attempt to add one.
- **A signed webhook is still only a claim.** It is not settled until
  `verify()` agrees. A test covers exactly this: a correctly signed callback
  saying `PAID` for a transaction the provider has not actually taken leaves the
  payment `PENDING`.
- **No transaction contains a network call.** The intent is committed, the
  provider is called with nothing open, the result is stored afterwards.

The interface has no `settle()` or `approve()`. The application cannot be asked
to settle money — it can only be told about a settlement that already happened
elsewhere.

### Settlement and activation share one transaction

`memberships` needs `payments` to create an obligation; `payments` would need
`memberships` to activate one. The existing event boundary avoids that circular
module dependency: `payments` emits a `PaymentSettled` event and the membership
and enrollment subscribers apply their effects using the same transaction
(`src/domain/payments/payment-events.ts`).

The November 10 cleanup removed the former two-transaction activation gap and
broad background reconciliation. A failed subscriber now rolls back payment
settlement. If a provider settles while the API is unavailable, its callback
retry or an explicit admin check of that payment can complete the same guarded
settlement path.

`POST /api/v1/admin/payments/:id/reconcile` verifies and repairs the UUID
selected by the administrator. It does not scan all payments:

| Situation | Detected by | Repair |
|-----------|-------------|--------|
| Provider says PAID, we say PENDING | Explicit verification of that payment's known provider reference | Same guarded amount/currency comparison and atomic settlement/subscriber transaction |
| We say PAID, historical entitlement effects need repair | Explicit admin request for that payment | Reapply the idempotent settlement subscribers in one transaction |

Every targeted provider settlement goes through the *same* amount/currency comparison as the
live path — a repair cannot settle something the webhook would have refused. A
mismatch is escalated to the log for manual review, never settled.

### Whish is deliberately incomplete

The provider interface, the mock provider, the webhook path, the signing, the
dedupe, the settlement and the reconciliation are all finished and tested. The
**real Whish adapter is not**, because there are no credentials and no API
documentation to build against.

What is real in `whish-payment.provider.ts`: HMAC-SHA256 signature verification
over the raw body, constant-time, fail-closed.

What is marked `TODO(whish)` and throws instead of guessing: the payment-request
endpoint and its field names, merchant authentication, and the transaction-status
lookup with Whish's own status vocabulary. A plausible-looking adapter built on
guessed field names fails in production, with real money, in a way no test
written against the guess would catch. An unconfigured Whish deployment cannot
start a payment at all — that is intended, not a gap.

Only one provider route is reachable per deployment (`PAYMENT_PROVIDER`), so a
Whish deployment does not also expose the mock's endpoint.

### Production takes no online payments, and says so

`PAYMENT_PROVIDER` has three values, and production accepts exactly one of them:

| Value | Where it is allowed | What it does |
|---|---|---|
| `disabled` | everywhere — **the production default** | Refuses every online attempt by name and rejects every webhook. Desk (cash) payments are unaffected. |
| `mock` | development and test only | An in-memory ledger whose redirect takes no money. **Refused at boot in production**, because it would show a member a payment flow that cannot complete. |
| `whish` | anywhere, but only with `WHISH_BASE_URL` and `WHISH_MERCHANT_ID` set | Fails closed on the unimplemented seams below. Requires `WHISH_WEBHOOK_SECRET` in production. |

`disabled` is a provider rather than an absent one so that "this deployment takes
no online payments" is a value an operator chooses and can read back from the
startup banner (`payments.provider: disabled`) — not an accident, and not a mock
quietly standing in for a real gateway. Enable `whish` only once the adapter is
implemented and verified against a sandbox; the setup guards make that a
deliberate act rather than an environment variable somebody flipped.

### Refunds are not implemented

The schema's safe base model is in place — `REFUND_PENDING` is distinct from
`REFUNDED`, plus `refundedAt`, `refundAmountMinor` and `refundReason`. No
endpoint uses them yet.

The brief asks for the safe base model and explicitly warns against building a
complex refund engine. With no provider refund API implemented, an endpoint could
only ever *pretend* a refund completed — which is the specific thing §45
prohibits. A cash refund at the desk is the one case that needs no provider, and
it is a small additive change when the product actually requires it.

---

## Classes

### Reserving a place is the acceptance

```
reserve a place            → CONFIRMED    plan covers it — nothing owed, ever
reserve a place            → APPROVED     she has a seat, nothing owed *yet*
coach confirms the class   → APPROVED     obligation raised, member notified
choose cash                → APPROVED     payment PENDING_CASH
desk takes the money       → CONFIRMED    payment PAID
```

**There is no per-member approval queue.** A member who qualifies has a seat the
moment her transaction commits, and the coach's decision is about the *class* —
whether it will run — not about the people on it. `PENDING` is no longer produced
by any path: it meant "waiting for the coach", and there is nothing to wait for.

The consequence that matters is that the seat count is real. `enrolledCount` is
the number of people holding places, which is what makes capacity honest and what
the minimum is measured against.

Each place is priced **at confirmation**, per member, from her own entitlement —
two members in one class can owe different amounts, and one may owe nothing.

### Enrollment state and payment state are separate

§32. The enrollment records whether she has a place; the payment records whether
it is paid for. `APPROVED + PENDING_CASH` is the combination that only makes
sense if they are apart — the place is reserved and the money is owed at the
door. `paymentStatus` on the API is **derived** on every read, never stored.

Cash is never marked paid by the system. It is marked paid when a person is
handed the money.

### One price resolver

§35 requires exactly one, because the failure of having two is precise: the
place is quoted at one price when it is requested and charged at another when it
settles. `ClassPricingService` is the only thing that turns an entitlement into
an amount.

| Situation | Amount |
|---|---|
| The plan covers the class | `0` — no payment at all |
| The plan names a per-class price | that price, in the plan's currency |
| Otherwise | the session's own price |

It reads the **snapshot** frozen on the subscription at purchase, never the live
plan. Editing a plan's allowance or per-class price therefore cannot reprice a
class booked inside a period someone already paid for — there is a test that
edits the plan and asserts the member still owes the original figure.

The allowance is counted over `[startsAt, endsAt)` of the subscription (Q17),
using the frontend's `requestedAt` dimension plus the upper bound it lacked. A
renewal therefore starts from a clean allowance, and a cancelled place gives its
class back.

### Capacity is a lock, not a count

§36 forbids `count()` then `insert()`. Every path that takes a place — member or
desk — first takes `FOR UPDATE` on the session row, then checks eligibility,
deadline, capacity, price and inserts, all inside that one transaction. Two
simultaneous requests for the last place produce one `201` and one `409 FULL`;
there is a test that runs them concurrently.

The desk is not an exception to this. An admin bypass is how a class ends up
over capacity while every member-facing path is correct.

### The minimum is a floor, not a hint

Confirming a class below `minParticipants` is a `409` from the explicit state
transition endpoint. Without it "the class needs four people" is advice the server does
not stand behind, and a class runs with one woman in it. The count is of *accepted*
places — everybody holding a seat, paid or not, because nobody has been asked to
pay before the class is confirmed. Cancelled places are not counted, so a
cancellation can drop a class back below the line.

`recommendation` and `canConfirm` on the session view are the same condition,
surfaced so the coach screen can enable the button rather than let her press it and
be refused. The server is still the authority: the check that counts happens under
the session row lock.

### The system never makes the coach's decision

`recommendClassDecision` returns `CONFIRM`, `CANCEL`, `SPLIT` or `NONE` and is a
pure function with no database client. Nothing calls it to write. Only an admin
confirms, cancels or completes a session, through a dedicated endpoint so it
cannot happen as a side effect of editing a title. `SPLIT` is surfaced because
the frontend suggests it; split groups are not implemented (§38 defers them).

### Class completion is explicit

A session's time window determines whether a new place or check-in is allowed.
Its stored lifecycle status changes through the explicit admin state endpoint;
there is no completion sweep. After the session has run, an admin can mark it
`COMPLETED`.

Completing it records **nothing** about anybody. A session ending says the session
ended, not that anyone attended — and no clock can tell the difference between the
member who came and the member who paid and stayed home. Attendance is an
observation a person makes at the door (§7), and it is written in exactly one
place: the class check-in.

The state transition does not infer `ATTENDED` or `NO_SHOW` for an enrollment.
Existing terminal states remain protected by the lifecycle rules.

---

## The floor: attendance and lockers

§21. Two tables carry this, and the shape of them is the whole point.

```
attendance          one row per visit; open while checked_out_at is null
locker_keys         a physical key, holding only AVAILABLE | OUT_OF_SERVICE
locker_assignments  assignment history; released_at closes a row
```

### Three states, one of them not stored

The frontend kept `status` **and** `assignedMemberId` on a key, and the audit
named the consequence: two fields that can contradict each other eventually do.
Here a key stores only what a person can decide — on the board, or withdrawn —
and `IN_USE` is what an open assignment *means*, computed on every read. There is
no value to drift and no way to mark a key available while a member still holds
it. `PATCH /admin/lockers/:id/state` accepts `AVAILABLE` and `OUT_OF_SERVICE`
only; asking for `IN_USE` is a 422 from the DTO, not a state change.

### History is the assignment table, not a field

`releaseLockerRow()` cleared the holder, the assignment time and the visit id, so
"who had key 14 last Tuesday" was unanswerable. A release here stamps
`released_at` and leaves the row, which makes
`GET /admin/lockers/:id/assignments` the history the frontend could not keep —
and makes the visit view able to show which key a member had *after* she handed
it back.

### Check-in is one transaction

```
member is active                 ← refused if suspended or archived
selected subscription is ACTIVE  ← belongs to this member; its plan is snapshotted
check-in time is not in future    ← 60-second clock tolerance
class is OPEN or CONFIRMED       ← only when a class is named
lock and reserve the key         ← before anything is written
insert the visit
attach the key to the visit
audit both
```

All of it in one transaction, so the failure the audit singles out cannot happen:
if the key is taken, the visit is not created either. The frontend assigned the
key *before* inserting the visit, passing an id that did not exist yet — which
worked only because both records lived in one in-memory object.

Two receptionists and one key produce one `201` and one `409`. The key row is
taken `FOR UPDATE` so the second waits, and the partial unique index
`locker_assignments_one_open_per_key` refuses the illegal insert if the lock is
ever bypassed.

### Check-out is guarded

`UPDATE … WHERE id = ? AND checked_out_at IS NULL`, so a double check-out affects
zero rows and is reported as a `409` rather than closing the visit twice with two
different timestamps. Reception may supply a check-out timestamp between the
visit's check-in and now, with a 60-second clock tolerance. The key is released
in the same transaction. The force-checkout action has been removed; the legacy
`forced_checkout` column is retained so old records keep their original value.

### A visit holds one key, and a member has one open visit

Both are checked inside the transaction, and both are also database constraints —
`attendance_one_open_per_member` is the one that matters under concurrency. A
second key through the locker-board assignment action is refused. Editing an
open visit can swap keys: it reserves the replacement, releases the old
assignment, and updates the visit in one transaction. Deleting a mistaken visit
releases its key and removes only that visit and its dependent assignments.

Completed visits can be edited or deleted. Historical locker labels are visit
snapshots, so correcting a label never reserves or changes a physical key.

### Class attendance is written at the door

`ClassEnrollment.status = ATTENDED` is set by reception, when the member actually
arrives — never by a class completing, a payment settling, an enrollment being
accepted, or a job running. Admission checks three things first: she holds an
accepted place, the class itself is confirmed, and she owes nothing on it.

That last check is the one with a trap in it. A plan-covered member has **no
payment row at all** — none was ever needed — so looking for settlement evidence
would lock her out of a class her membership already paid for. Only an uncovered
place must show a `PAID` obligation, and choosing "cash" is not paying.

### One visit, however many classes

The `attendance` row is the *physical visit*; class attendance lives on the
enrollment. A member who comes for the floor and then takes two classes has one
visit and two attended places, not two visits — her locker stays tied to the
visit she is actually on. Checking in for a class while already inside reuses the
open visit; checking in for open gym a second time is still refused, because the
desk needs to be told she is already in rather than shown a screen that silently
did nothing.

### Attendance requires an active subscription

`AdminAttendanceView.membership` reports `status`, `isLapsed` and `endsAt`, so the
desk can ask for a renewal. New check-ins require a selected subscription owned
by the member with status `ACTIVE`. The visit stores the subscription, plan, and
plan-name snapshot; legacy visits keep these columns nullable. The badge is
derived through `MembershipsService`, and the list path batches it into one
query rather than one per row.

The history tabs use server-side member search and plan filtering. `history=recent`
returns completed visits checked in today in `Asia/Beirut`; `history=record` uses
inclusive `from` and `to` calendar dates, defaulting to the current month through
today. Both history modes return ten visits per page.

### Endpoints

| Method | Route | Notes |
|---|---|---|
| `GET` | `/admin/attendance` | `{ items, total, page, pageSize }`; filters: `currentlyInside`, `history`, `memberId`, `q`, `planId`, `subscriptionId`, `from`, `to` |
| `POST` | `/admin/attendance/check-in` | Required member and active `subscriptionId`; optional `checkedInAt`, key, or class |
| `POST` | `/admin/attendance/:id/check-out` | Optional `checkedOutAt`; closes the visit and releases its key atomically |
| `PATCH` | `/admin/attendance/:id` | Correct times and attended subscription; swap an open visit's key or correct a completed visit's key label |
| `DELETE` | `/admin/attendance/:id` | Delete one visit and its assignments, releasing any held key atomically |
| `GET` | `/me/attendance` | The member's own visits, resolved from the session |
| `GET` | `/admin/lockers` | The whole board, numerically ordered, not paginated |
| `POST` | `/admin/lockers` | Add a key |
| `PATCH` | `/admin/lockers/:id` | Relabel, or clear/set the note |
| `PATCH` | `/admin/lockers/:id/state` | Withdraw or restore. `409` while it is out |
| `POST` | `/admin/lockers/:id/assign` | `409 LOCKER_NOT_AVAILABLE` on a taken key |
| `POST` | `/admin/lockers/:id/release` | Hand a key back without closing the visit |
| `GET` | `/admin/lockers/:id/assignments` | The history, newest first |

The audit splits these between RECEPTIONIST (check in/out, assign, release) and
OWNER (add, relabel, withdraw). This build has one admin role by decision, so all
of them are `ADMIN`.

---

## Scripts

```bash
npm run start:dev        # watch mode
npm run typecheck        # tsc --noEmit
npm run prisma:validate  # schema syntax
npm run migrate:dev      # create + apply migrations (development)
npm run migrate:deploy   # apply migrations (staging/production)
npm run db:seed
npm run test:unit
npm run test:integration # needs a test database
npm run test:concurrency # the four race-condition tests
```
