/**
 * Prisma CLI configuration.
 *
 * Two different CLIs load this file, and both must be able to:
 *
 *   1. The ORM CLI this application pins (6.19.3), for `generate` and `migrate`.
 *   2. The Composer deploy CLI, invoked on demand for `deploy` / `dev`, which
 *      reads the `composer` section below and nothing else.
 *
 * ─── WHY `defineConfig` FROM `prisma/config` ─────────────────────────────────
 *
 * The Composer documentation shows `definePrismaConfig` from `prisma/config`.
 * That helper does not exist in 6.19.3 — it belongs to the newer CLI — so
 * importing it by name would resolve against the *pinned* CLI and be undefined.
 * A bare default object fails outright: the ORM CLI reports "Failed to parse
 * syntax of config file" and every command stops, including `generate`, which
 * runs before every build. `defineConfig` is the helper both resolve, and it
 * passes the `composer` key through untouched.
 *
 * ─── WHY .env IS LOADED HERE ─────────────────────────────────────────────────
 *
 * The ORM CLI normally loads `.env` itself, but it stops doing so as soon as a
 * Prisma config file exists ("Prisma config detected, skipping environment
 * variable loading"). Without this, `prisma migrate` and `prisma validate`
 * would fail locally with "Environment variable not found: DATABASE_URL".
 * Loading it here keeps local commands working; a real environment variable
 * still wins, so production and CI are unaffected. This mirrors what
 * `prisma/seed.ts` and `prisma/content-bootstrap.ts` already do.
 *
 * ─── THE COMPOSER SECTION ────────────────────────────────────────────────────
 *
 * Read only by the deploy CLI. See docs/deployment.md §9 for the full runbook.
 */

import { existsSync } from 'node:fs';
import { defineConfig as composer } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { defineConfig } from 'prisma/config';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * The `composer` section.
 *
 * The cast is deliberate and load-bearing. The pinned ORM CLI's `PrismaConfig`
 * type has no `composer` field — the key belongs to the deploy CLI, which is a
 * different, newer `prisma` — but 6.19.3 passes unknown keys through unchanged
 * rather than rejecting them, which is why this works at runtime. Casting keeps
 * the section itself fully typed (via `composer()`, which is where the real
 * validation lives) while telling the compiler the extra key is intended.
 */
const composerSection = composer({
  extensions: [prismaCloud(), nodeBuild()],
  state: prismaState(),
});

export default defineConfig({
  composer: composerSection,
} as unknown as Parameters<typeof defineConfig>[0]);
