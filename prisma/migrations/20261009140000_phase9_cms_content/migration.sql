-- Phase 9: the public content catalogue.
--
-- Three additive changes, no destructive ones:
--
--   1. `membership_plans.billing_period` — the localized label the price card
--      prints under the amount ("per month", "للزيارة"). It was the one field
--      of a public plan card with nowhere to live; the frontend kept it in
--      `pricing.ts` and the renderer had no column to read.
--
--   2. `training_packages` — the personal-training bundles the website already
--      advertises. They are content, not a product: nothing here can be bought,
--      and there is no relation to `subscriptions` to build a checkout on.
--
--   3. `ContentSectionKey.VISIT_HEADING` — the public "visit" section's heading.
--      It is its own key because the admin's location screen saves the LOCATION
--      payload whole, so a heading folded into it would be dropped on save.
--
-- Nothing is dropped or reinterpreted, so no existing row changes meaning.
--
-- NOTE: this migration deliberately does NOT drop
-- `users_phone_normalized_prefix_idx`. That index is a prefix index Prisma
-- cannot express in `schema.prisma`, so `migrate dev` proposes dropping it on
-- every subsequent schema change. It belongs to the invariants migration and is
-- load-bearing for the phone-duplicate check; the generated statement was
-- removed by hand. See the note in the invariants migration.

-- =============================================================================
-- 1. SCHEMA
-- =============================================================================

-- `ALTER TYPE ... ADD VALUE` is additive and is not used in this transaction,
-- so the new label is simply present for the next statement that needs it.
ALTER TYPE "ContentSectionKey" ADD VALUE IF NOT EXISTS 'VISIT_HEADING';

-- NOT NULL with an empty-object backfill: the migration must succeed on a
-- database that already holds plans, and it cannot know their period labels
-- (they are content). `{}` is therefore a sentinel meaning "no label imported
-- yet". The API's write DTO requires both languages, and the content import
-- reports any row still holding the sentinel as incomplete rather than
-- publishing a blank line above a price.
ALTER TABLE "membership_plans"
  ADD COLUMN "billing_period" JSONB NOT NULL DEFAULT '{}';

CREATE TABLE "training_packages" (
    "id" UUID NOT NULL,
    "name" JSONB NOT NULL,
    "description" JSONB NOT NULL,
    "sessions" INTEGER NOT NULL,
    "price_minor" BIGINT NOT NULL,
    "currency_code" VARCHAR(3) NOT NULL,
    "billing_period" JSONB NOT NULL DEFAULT '{}',
    "benefits" JSONB NOT NULL,
    "status" "ContentStatus" NOT NULL DEFAULT 'DRAFT',
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "published_at" TIMESTAMPTZ(6),

    CONSTRAINT "training_packages_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "training_packages_status_position_idx"
  ON "training_packages"("status", "position");

ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_currency_code_fkey"
  FOREIGN KEY ("currency_code") REFERENCES "currencies"("code")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- =============================================================================
-- 2. CHECK CONSTRAINTS
-- =============================================================================

-- A bundle of zero sessions is not a product. The website advertises 1, 10 and
-- 15; the constraint is the floor, not the list.
ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_sessions_positive"
  CHECK ("sessions" > 0);

ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_price_non_negative"
  CHECK ("price_minor" >= 0);

ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_position_non_negative"
  CHECK ("position" >= 0);

-- The website's plan cards are bilingual; a card with a name in one language
-- only is a blank tile for half the visitors. Same rule the invariants
-- migration applies to `membership_plans.name`.
ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_name_localized"
  CHECK (
    jsonb_typeof("name") = 'object'
    AND "name" ? 'en' AND "name" ? 'ar'
    AND length(btrim("name" ->> 'en')) > 0
    AND length(btrim("name" ->> 'ar')) > 0
  );

ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_description_localized"
  CHECK (
    jsonb_typeof("description") = 'object'
    AND "description" ? 'en' AND "description" ? 'ar'
  );

-- The period label is allowed to be the empty backfill sentinel (see above) but
-- must never be a scalar, an array or null, so every reader can rely on the
-- object shape.
ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_billing_period_shape"
  CHECK (jsonb_typeof("billing_period") = 'object');

ALTER TABLE "training_packages"
  ADD CONSTRAINT "training_packages_billing_period_shape"
  CHECK (jsonb_typeof("billing_period") = 'object');
