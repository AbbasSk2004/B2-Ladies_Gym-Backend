-- Phase 8: programmes, progress, and notifications.
--
-- Two new audit entities and their actions. The audit vocabulary is declared as
-- enums so a typo is a compile error rather than an unqueryable row, and the
-- programme and progress screens are member-authored writes like any other —
-- they belong in the same history as a profile edit, not outside it.
--
-- `ALTER TYPE ... ADD VALUE` is used rather than a type rebuild: nothing is
-- being removed or reinterpreted, so the existing rows stay valid and the
-- statements are additive. Appending rather than inserting keeps the values a
-- reader sees in the same order the enum was grown.

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WORKOUT_PLAN_SAVED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WORKOUT_DAY_ADDED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WORKOUT_DAY_UPDATED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WORKOUT_DAY_REMOVED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EXERCISE_ADDED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EXERCISE_UPDATED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EXERCISE_REMOVED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WEIGHT_ENTRY_LOGGED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WEIGHT_ENTRY_REMOVED';

ALTER TYPE "AuditEntity" ADD VALUE IF NOT EXISTS 'PROGRAM';
ALTER TYPE "AuditEntity" ADD VALUE IF NOT EXISTS 'WEIGHT_ENTRY';

-- The progress screen reads one member's readings newest-first, and the
-- uniqueness that makes the daily upsert atomic is on (member_id, date). The
-- descending read is the same two columns in the other direction, so the
-- existing index already serves it and no second index is added.
--
-- The notifications list is the same shape: UNIQUE(member_id, type, dedupe_key)
-- for the writers, and the existing (member_id, created_at DESC) index for the
-- reader. Both were created in the init migration.
