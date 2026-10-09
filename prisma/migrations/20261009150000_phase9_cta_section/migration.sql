-- Phase 9, part 2: the public call-to-action block.
--
-- `mock-content.ts` renders a CTA section between the reviews and the FAQ —
-- eyebrow, quote, description and a button — and it is a section the content
-- owner wrote, not one derived from anything else. It had no key, so importing
-- the public site's content whole would have dropped it.
--
-- This is a second migration rather than an edit to 20261009140000 because that
-- one has already been applied: an applied migration is a fact about a database,
-- and rewriting it would desynchronise every database that ran it.

ALTER TYPE "ContentSectionKey" ADD VALUE IF NOT EXISTS 'CTA';
