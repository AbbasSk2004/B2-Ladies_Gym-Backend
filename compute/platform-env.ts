/**
 * Binds the platform-supplied database URL to `process.env`.
 *
 * WHY THIS IS A MODULE AND NOT A LINE IN `server.ts`
 * --------------------------------------------------
 * `src/core/prisma/db.ts` reads `process.env.DATABASE_URL` while building its
 * connection pool, and module evaluation follows the import graph — so by the
 * time a statement in `server.ts`'s body could assign the URL, `../src/main`
 * (and therefore `db.ts`) has already been evaluated and the pool already
 * built. On Composer there is no `.env`, so that pool would have been
 * constructed with an unset connection string and would have fallen back to
 * libpq's own `PG*` defaults instead of the platform's database.
 *
 * Importing this before `../src/main` is what makes the assignment land first.
 *
 * The port and host are set from `server.ts` and are unaffected: the
 * configuration layer reads those at dependency-injection time, not at module
 * scope.
 */

import service from './service.ts';

process.env['DATABASE_URL'] = service.load().db.url;
