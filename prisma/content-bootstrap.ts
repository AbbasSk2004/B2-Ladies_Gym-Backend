/**
 * Content bootstrap — put the public website's real content into PostgreSQL.
 *
 * Run it once per database, before the website is switched to read from this
 * API, and again after any change to `prisma/content/public-content.ts`:
 *
 *     npm run content:bootstrap
 *     npm run content:bootstrap -- --overwrite      # discard local edits
 *
 * ─── WHAT IT IS NOT ──────────────────────────────────────────────────────────
 *
 * It is NOT the application seed. `npm run db:seed` creates the administrator,
 * the reference data and a set of demonstration members and classes; this script
 * imports content and nothing else. It is not run at application start-up, and
 * it creates no members, no payments and no classes.
 *
 * It is NOT destructive. Nothing is deleted, and a value that is already set is
 * left alone — so an administrator's edit to a price, a review or a heading
 * survives a re-run, and re-running twice produces the same database as running
 * once. Anything it finds already holding a different value is printed under
 * DIVERGED rather than corrected, because deciding which side is right is a
 * judgement about the business, not a migration step.
 *
 * The one thing it does write over an empty value is a gap: a column that holds
 * nothing yet. That is what completes a plan imported by an earlier version, and
 * what makes the script safe to run against a database that has been in use.
 */

import { existsSync } from 'node:fs';
import { importCanonicalContent, printReport } from './content/import-content';

// Node 20.12+ can load .env without a dependency, matching prisma/seed.ts.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * The process-wide client, required rather than imported.
 *
 * `db.ts` sizes its `pg.Pool` when it is first evaluated and reads
 * `DATABASE_URL` at that moment. A top-level `import` would be hoisted ahead of
 * the `loadEnvFile` above, so it is required here, after the load.
 */
const { db, pool } = require('../src/core/prisma/db') as typeof import('../src/core/prisma/db');

async function main(): Promise<void> {
  const overwrite = process.argv.includes('--overwrite');

  if (!process.env['DATABASE_URL']) {
    throw new Error(
      'DATABASE_URL is not set. Export it or put it in .env before running the content bootstrap.',
    );
  }

  try {
    const target = (process.env['DATABASE_URL'] ?? '')
      .replace(/:\/\/([^:]+):[^@]*@/, '://$1:****@')
      .replace(/\?.*$/, '');
    console.log(`Importing the public website's content into ${target}`);
    if (overwrite) {
      console.log('--overwrite: existing values WILL be replaced by the canonical content.');
    }
    console.log('');

    const report = await importCanonicalContent(db, { overwrite });
    printReport(report);

    console.log('');
    if (report.incomplete.length > 0) {
      console.log(
        'Import finished, but the rows listed under INCOMPLETE are still missing content.',
      );
      // A non-zero exit so a deployment pipeline stops here rather than
      // publishing a plan card with a blank price period.
      process.exitCode = 1;
    } else {
      console.log('Import finished. Nothing was deleted.');
    }
  } finally {
    // Close the client, then the pool it was handed, so the process exits.
    await db.close();
    if (!pool.ended) await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Content bootstrap failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
