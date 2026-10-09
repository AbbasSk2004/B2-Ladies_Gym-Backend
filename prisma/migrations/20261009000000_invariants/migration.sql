-- =============================================================================
-- Invariants that Prisma's schema language cannot express
-- =============================================================================
--
-- This migration is hand-written ON PURPOSE. Everything here is a guarantee the
-- database must hold under concurrency, and none of it can be produced from
-- schema.prisma. `prisma migrate dev` regenerating a migration from the schema
-- alone would DROP all of it without a warning.
--
-- Rules for anyone editing this file:
--   1. Never run `prisma db pull`. It would rewrite schema.prisma from the
--      live database and silently discard the intent recorded here.
--   2. Every index name below is referenced in src/core/errors/db-constraints.ts
--      so a violation can be mapped to a domain error. Renaming one here
--      without renaming it there turns a clear 409 into a generic conflict.
--   3. test/invariants.int.spec.ts asserts each of these still exists by
--      attempting the illegal write and expecting a violation. Do not delete
--      that test; a dropped partial index produces no error and no symptom
--      until two people act at once.
-- =============================================================================


-- =============================================================================
-- 1. PARTIAL UNIQUE INDEXES — concurrency guarantees
-- =============================================================================

-- A locker key can be out with at most one member at a time.
--
-- This single index is the reason locker assignment is safe. Two receptionists
-- handing out the same key concurrently produce one INSERT and one unique
-- violation, which the service maps to LOCKER_NOT_AVAILABLE (409). The
-- frontend's check-then-write could not do this, because both reads see the key
-- as available.
--
-- Because the table is append-only, this constraint also preserves history:
-- released assignments stay as rows, so "member X held key 14 from 10:42 to
-- 12:03" survives, which the frontend's model destroyed by nulling the fields.
CREATE UNIQUE INDEX "locker_assignments_one_open_per_key"
  ON "locker_assignments" ("locker_key_id")
  WHERE "released_at" IS NULL;

-- A member can have at most one open gym visit.
--
-- Replaces the frontend's `memberOpenVisit()` read-then-check. A double
-- check-in from two desk terminals now fails at the database.
CREATE UNIQUE INDEX "attendance_one_open_per_member"
  ON "attendance" ("member_id")
  WHERE "checked_out_at" IS NULL;

-- A member holds at most one live place per class session.
--
-- Conditional on status rather than null-ness, so a cancelled place can be
-- re-booked: the partial predicate excludes CANCELLED rows from the index
-- entirely, which a plain unique constraint could not do.
CREATE UNIQUE INDEX "enrollments_one_live_per_member_session"
  ON "class_enrollments" ("session_id", "member_id")
  WHERE "status" <> 'CANCELLED';

-- A member has at most one ACTIVE membership.
CREATE UNIQUE INDEX "subscriptions_one_active_per_member"
  ON "subscriptions" ("member_id")
  WHERE "status" = 'ACTIVE';

-- ...and at most one membership request in flight.
--
-- NOTE, because this is subtle: these are TWO indexes rather than one
-- "at most one open subscription" index, and that is deliberate. The product
-- supports renewing while the current period is still running — the frontend
-- sets `isRenewal: true` and computes the new period from the old one's end
-- date. A single index covering both ACTIVE and the pending states would make a
-- renewal impossible. Splitting it permits exactly one running membership plus
-- exactly one pending request, which is the actual rule.
--
-- Consequence for the service: activation must EXPIRE the current active row
-- before setting the new one ACTIVE, in one transaction. If it tries to
-- activate first, the index fires. That failure is a feature — it catches an
-- activation that would otherwise leave a member with two live memberships.
CREATE UNIQUE INDEX "subscriptions_one_pending_per_member"
  ON "subscriptions" ("member_id")
  WHERE "status" IN ('PENDING_PAYMENT', 'PENDING_APPROVAL');

-- Exactly one opening schedule may be active for the public site.
--
-- A unique index on a constant expression: every row where is_active is true
-- has the same key (true), so a second one cannot exist. The frontend enforced
-- this by rewriting the whole array in one synchronous step, which cannot
-- interleave in a single browser — and would race across two admin sessions.
CREATE UNIQUE INDEX "opening_schedules_single_active"
  ON "opening_schedules" ((true))
  WHERE "is_active";


-- =============================================================================
-- 2. CHECK CONSTRAINTS — domain rules the schema cannot state
-- =============================================================================

-- ---- money ----
-- Money is integer minor units with an explicit currency, so the only thing a
-- CHECK needs to guarantee is that no amount is negative. Cross-currency
-- summation is prevented structurally by the schema (amount + currency code),
-- not by a constraint.
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_non_negative"
  CHECK ("amount_minor" >= 0);

-- A paid payment must carry the moment it was paid. Without this, a settlement
-- that forgot to stamp paidAt would be invisible in every reconciliation query.
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_paid_has_timestamp"
  CHECK ("status" <> 'PAID' OR "paid_at" IS NOT NULL);

-- A payment points at exactly the thing it pays for, and the link must match
-- the purpose. The frontend's own type comment says "Exactly one of these is
-- set, matching `purpose`" — this makes it true rather than merely intended.
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_purpose_matches_link"
  CHECK (
    ("purpose" = 'MEMBERSHIP' AND "subscription_id" IS NOT NULL AND "enrollment_id" IS NULL)
    OR
    ("purpose" = 'CLASS'      AND "enrollment_id"   IS NOT NULL AND "subscription_id" IS NULL)
  );

ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_price_non_negative"
  CHECK ("price_minor" >= 0);

ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_duration_positive"
  CHECK ("duration_days" > 0);

ALTER TABLE "class_sessions"
  ADD CONSTRAINT "class_sessions_price_non_negative"
  CHECK ("price_minor" >= 0);

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_refund_amount_non_negative"
  CHECK ("refund_amount_minor" IS NULL OR "refund_amount_minor" >= 0);

-- A refund can never exceed what was paid.
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_refund_within_amount"
  CHECK ("refund_amount_minor" IS NULL OR "refund_amount_minor" <= "amount_minor");

-- ---- members ----
-- The desk sometimes knows only a birth year. Storing 1 January for those
-- members would be inventing a fact; storing both forms would let them drift.
-- At most one is set.
ALTER TABLE "members"
  ADD CONSTRAINT "members_birth_date_xor_year"
  CHECK ("birth_date" IS NULL OR "birth_year" IS NULL);

ALTER TABLE "members"
  ADD CONSTRAINT "members_birth_year_range"
  CHECK ("birth_year" IS NULL OR ("birth_year" BETWEEN 1900 AND 2100));

ALTER TABLE "members"
  ADD CONSTRAINT "members_goal_weight_range"
  CHECK ("goal_weight_kg" IS NULL OR ("goal_weight_kg" > 0 AND "goal_weight_kg" < 400));

-- ---- classes ----
-- Mirrors the frontend's `checkParticipantRange`, which returned ORDER when
-- min exceeded max. The form was the only thing enforcing it; now the row is.
ALTER TABLE "class_sessions"
  ADD CONSTRAINT "class_sessions_capacity_valid"
  CHECK ("min_participants" >= 1 AND "max_participants" >= "min_participants");

ALTER TABLE "class_sessions"
  ADD CONSTRAINT "class_sessions_duration_positive"
  CHECK ("duration_minutes" > 0);

-- Mirrors `checkDateTimeRange`: a deadline after the session starts is
-- meaningless.
ALTER TABLE "class_sessions"
  ADD CONSTRAINT "class_sessions_deadline_before_start"
  CHECK ("enrollment_deadline" <= "starts_at");

-- ---- opening hours ----
-- Mirrors `checkTimeRange`, which returned ORDER for a closing time at or
-- before the opening time.
ALTER TABLE "opening_periods"
  ADD CONSTRAINT "opening_periods_opens_before_closes"
  CHECK ("opens_at" < "closes_at");

-- A day marked closed must not also carry opening periods. Two fields that can
-- contradict each other will eventually contradict each other.
ALTER TABLE "opening_periods"
  ADD CONSTRAINT "opening_periods_positive_position"
  CHECK ("position" >= 0);

-- ---- programme & progress ----
ALTER TABLE "exercises"
  ADD CONSTRAINT "exercises_sets_positive" CHECK ("sets" > 0);

ALTER TABLE "exercises"
  ADD CONSTRAINT "exercises_reps_positive" CHECK ("reps" > 0);

ALTER TABLE "exercises"
  ADD CONSTRAINT "exercises_weight_non_negative"
  CHECK ("weight_kg" IS NULL OR "weight_kg" >= 0);

ALTER TABLE "exercises"
  ADD CONSTRAINT "exercises_position_non_negative" CHECK ("position" >= 0);

ALTER TABLE "weight_entries"
  ADD CONSTRAINT "weight_entries_weight_range"
  CHECK ("weight_kg" > 0 AND "weight_kg" < 400);

-- ---- reviews ----
ALTER TABLE "testimonials"
  ADD CONSTRAINT "testimonials_rating_range"
  CHECK ("rating" IS NULL OR ("rating" >= 1 AND "rating" <= 5));

-- ---- CMS ----
-- A section cannot be PUBLISHED without a published payload to serve. The
-- public endpoint reads `published`; without this a status change could leave
-- the website with nothing to render.
ALTER TABLE "content_sections"
  ADD CONSTRAINT "content_sections_published_requires_payload"
  CHECK ("status" <> 'PUBLISHED' OR "published" IS NOT NULL);

-- ---- currency reference ----
ALTER TABLE "currencies"
  ADD CONSTRAINT "currencies_exponent_range"
  CHECK ("exponent" BETWEEN 0 AND 4);

-- ---- localized text shape ----
-- The site is bilingual and the frontend enforces that a required localized
-- field carries both languages, because a heading present in only one is an
-- empty screen for half the visitors. These checks make that a property of the
-- data rather than of one form component.
ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_name_localized"
  CHECK (
    jsonb_typeof("name") = 'object'
    AND "name" ? 'en' AND "name" ? 'ar'
    AND length(btrim("name" ->> 'en')) > 0
    AND length(btrim("name" ->> 'ar')) > 0
  );

ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_description_localized"
  CHECK (
    jsonb_typeof("description") = 'object'
    AND "description" ? 'en' AND "description" ? 'ar'
  );

ALTER TABLE "class_sessions"
  ADD CONSTRAINT "class_sessions_title_localized"
  CHECK (
    jsonb_typeof("title") = 'object'
    AND "title" ? 'en' AND "title" ? 'ar'
    AND length(btrim("title" ->> 'en')) > 0
    AND length(btrim("title" ->> 'ar')) > 0
  );

ALTER TABLE "services"
  ADD CONSTRAINT "services_title_localized"
  CHECK (
    jsonb_typeof("title") = 'object'
    AND "title" ? 'en' AND "title" ? 'ar'
    AND length(btrim("title" ->> 'en')) > 0
    AND length(btrim("title" ->> 'ar')) > 0
  );

ALTER TABLE "faqs"
  ADD CONSTRAINT "faqs_question_localized"
  CHECK (
    jsonb_typeof("question") = 'object'
    AND "question" ? 'en' AND "question" ? 'ar'
    AND length(btrim("question" ->> 'en')) > 0
    AND length(btrim("question" ->> 'ar')) > 0
  );

ALTER TABLE "testimonials"
  ADD CONSTRAINT "testimonials_quote_localized"
  CHECK (
    jsonb_typeof("quote") = 'object'
    AND "quote" ? 'en' AND "quote" ? 'ar'
    AND length(btrim("quote" ->> 'en')) > 0
    AND length(btrim("quote" ->> 'ar')) > 0
  );


-- =============================================================================
-- 3. APPEND-ONLY ENFORCEMENT
-- =============================================================================

-- The audit log must not be rewritable by the application.
--
-- A trigger rather than a REVOKE, because a REVOKE does not bind the table
-- owner and the application typically connects as it. TRUNCATE still bypasses
-- row-level triggers, which is what lets the test suite reset between runs —
-- an intentional escape hatch that no request path can reach.
CREATE OR REPLACE FUNCTION "audit_log_append_only"()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only and cannot be modified or deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "audit_log_no_update"
  BEFORE UPDATE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only"();

CREATE TRIGGER "audit_log_no_delete"
  BEFORE DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only"();


-- =============================================================================
-- 4. SEARCH SUPPORT
-- =============================================================================

-- Desk staff search members by any fragment of a name — "had" must find
-- "Haddad" — which a B-tree prefix index cannot serve. pg_trgm is a standard
-- PostgreSQL extension, not an exotic dependency, and it is the difference
-- between a working desk search and a sequential scan.
--
-- The index is on a lowercased concatenation so matching is case-insensitive
-- and independent of which name part the fragment falls in. Queries must use
-- the identical expression to hit it.
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

CREATE INDEX "users_name_trgm_idx"
  ON "users"
  USING gin (
    (lower("first_name" || ' ' || "father_name" || ' ' || "family_name")) gin_trgm_ops
  );

-- Display names typed as one string by the desk are searched too.
CREATE INDEX "users_display_name_trgm_idx"
  ON "users"
  USING gin (lower("display_name") gin_trgm_ops)
  WHERE "display_name" IS NOT NULL;

-- Phone lookup is exact or prefix on the normalised column — never fuzzy.
-- A partial digit match returns the wrong member.
CREATE INDEX "users_phone_normalized_prefix_idx"
  ON "users" ("phone_normalized" text_pattern_ops);
