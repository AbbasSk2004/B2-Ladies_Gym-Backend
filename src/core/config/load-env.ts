/**
 * Loads `.env` into `process.env`.
 *
 * WHY THIS EXISTS
 * ---------------
 * Prisma 6 loaded `.env` for us: importing `@prisma/client` pulled in dotenv as
 * a side effect, and because `PrismaService` extended `PrismaClient` that side
 * effect ran long before `loadConfiguration()` read the environment. Prisma 8
 * removed both the generated client and that behaviour, so without this the
 * application boots straight into
 *
 *     ConfigError: Missing required environment variable DATABASE_URL.
 *
 * The integration suite never noticed because `test/setup.ts` loads `.env`
 * itself, and the seed scripts load it explicitly too — the servers were the
 * only paths relying on the side effect.
 *
 * WHY IT IS A MODULE RATHER THAN A LINE IN `main.ts`
 * --------------------------------------------------
 * Imports are evaluated before the importing file's body, so a
 * `process.loadEnvFile('.env')` statement inside `main.ts` would run *after*
 * `./app.module` — and therefore after `src/core/prisma/db.ts`, which builds its
 * connection pool from `process.env.DATABASE_URL` at module scope. Importing
 * this first is what guarantees the environment is populated before anything
 * reads it.
 *
 * A real environment variable still wins, so production and CI are unaffected.
 */

import { existsSync } from 'node:fs';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}
