-- Corrects the class-enrollment lifecycle.
--
-- THE PROBLEM
--
-- `EnrollmentStatus` had six states, and three of them (`PENDING`, `APPROVED`,
-- `CONFIRMED`) described the same fact — "she holds a live place" — from three
-- different angles, none of which was the member's. Worse, the booking path
-- chose between `APPROVED` and `CONFIRMED` on `coveredByPlan`: a place the
-- member's plan paid for was written as `CONFIRMED` at the instant she reserved
-- it, before any coach had confirmed the class. The enrollment was asserting a
-- decision about the *class* that had not been made, and it was asserting a
-- different thing about her place depending on how she was paying for it.
--
-- THE CORRECTION
--
-- The four concepts are separated, and the enrollment keeps only its own:
--
--   enrollment   — does she hold a place?          -> ACCEPTED / CANCELLED
--   class session — will the class run?             -> ClassSession.status
--   money        — does she owe, and has she paid?  -> payments.status
--   attendance   — did she turn up?                 -> ATTENDED
--
-- Reserving a place IS the acceptance, so a live place is always `ACCEPTED`
-- regardless of who is paying. There is no enrollment-level `CONFIRMED`: the
-- coach confirms the class, and that lives on `class_sessions.status`.
--
-- Existing rows are mapped, not deleted. Every legacy state that meant "she
-- holds a place" — `PENDING` (waiting on a coach who was never in the loop),
-- `APPROVED` (accepted, unpaid) and `CONFIRMED` (accepted; on the old covered
-- path, accepted and possibly not even confirmed as a class) — becomes
-- `ACCEPTED`, which is the single fact all three shared. `CANCELLED`,
-- `ATTENDED` and `NO_SHOW` are carried across unchanged.
--
-- The enum is replaced rather than ADD VALUE'd because PostgreSQL cannot remove
-- a value from an existing enum, and leaving three dead values behind would
-- invite the next reader to use them. The mapping happens in the cast, so the
-- whole migration is one atomic step with no window in which a row holds a
-- value the type does not accept.

-- The partial predicate mentions the enum, so it is stored as a constant of the
-- old type and would keep the old type alive. Rebuilt at the end.
DROP INDEX "enrollments_one_live_per_member_session";

CREATE TYPE "EnrollmentStatus_new" AS ENUM ('ACCEPTED', 'CANCELLED', 'ATTENDED', 'NO_SHOW');

ALTER TABLE "class_enrollments"
  ALTER COLUMN "status" TYPE "EnrollmentStatus_new"
  USING (
    CASE "status"::text
      WHEN 'PENDING'   THEN 'ACCEPTED'
      WHEN 'APPROVED'  THEN 'ACCEPTED'
      WHEN 'CONFIRMED' THEN 'ACCEPTED'
      ELSE "status"::text
    END
  )::"EnrollmentStatus_new";

ALTER TYPE "EnrollmentStatus" RENAME TO "EnrollmentStatus_old";
ALTER TYPE "EnrollmentStatus_new" RENAME TO "EnrollmentStatus";
DROP TYPE "EnrollmentStatus_old";

-- A member holds at most one live place per class session. Unchanged in
-- meaning: a cancelled place frees its seat, a re-booking is a new row.
CREATE UNIQUE INDEX "enrollments_one_live_per_member_session"
  ON "class_enrollments" ("session_id", "member_id")
  WHERE "status" <> 'CANCELLED';

-- One place is owed for exactly once.
--
-- `EnrollmentsService.raiseObligation` already returns the existing row and the
-- confirm path already holds the session lock, so this is a backstop rather
-- than the mechanism — but it is the backstop that makes "a retry cannot
-- double-charge" a property of the database instead of a property of every
-- caller remembering to check first. Membership payments are unaffected: their
-- enrollment_id is NULL and the predicate excludes NULLs.
CREATE UNIQUE INDEX "payments_one_obligation_per_enrollment"
  ON "payments" ("enrollment_id")
  WHERE "enrollment_id" IS NOT NULL;
