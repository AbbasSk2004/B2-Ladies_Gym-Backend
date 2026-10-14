/**
 * Prisma CLI configuration.
 *
 * Two CLIs load this file:
 *
 *   1. The Prisma 8 CLI (`prisma`), which reads the `orm` section — the
 *      contract source, the database connection, and the extensions.
 *   2. The Composer deploy CLI, invoked for `deploy` / `dev`, which reads the
 *      `composer` section and nothing else.
 *
 * ─── WHY THE ENVELOPE ────────────────────────────────────────────────────────
 *
 * Prisma 8 requires `definePrismaConfig({ orm: ormConfig({...}) })`. A flat
 * `defineConfig({ contract })` default export fails with
 * `CONFIG.VERSION_MARKER_MISSING`; there is no flat form. `definePrismaConfig`
 * comes from `@prisma/cli-engine`, and the `orm` section from the target
 * façade `@prisma/orm-postgres/config` (aliased `ormConfig` because the name
 * `defineConfig` is also the Composer helper's).
 *
 * ─── WHY .env IS LOADED HERE ─────────────────────────────────────────────────
 *
 * The Prisma CLI stops loading `.env` as soon as a config file exists. Without
 * this, `contract emit` / `db verify` / `migration plan` would fail locally
 * with "Environment variable not found: DATABASE_URL". A real environment
 * variable still wins, so production and CI are unaffected. This mirrors what
 * `prisma/seed.ts` and `prisma/content-bootstrap.ts` already do.
 */

import { existsSync } from 'node:fs';
import { definePrismaConfig } from '@prisma/cli-engine';
import { defineConfig as composer } from '@prisma/composer/config';
import { nodeBuild } from '@prisma/composer/node/control';
import { prismaCloud, prismaState } from '@prisma/composer-prisma-cloud/control';
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * The `composer` section, read only by the deploy CLI.
 *
 * See docs/deployment.md §9 for the full runbook.
 */
const composerSection = composer({
  extensions: [
    prismaCloud({
      workspaceId: 'lduo6jagorlymxj35etpbphq',
      region: 'eu-west-3',
    }),
    nodeBuild(),
  ],
  state: prismaState(),
});

export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    db: { connection: process.env['DATABASE_URL']! },
  }),
  composer: composerSection,
} as Parameters<typeof definePrismaConfig>[0]);
