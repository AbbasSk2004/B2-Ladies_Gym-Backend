import { restoreRehearsal } from './backup-tools.mjs';

try {
  const args = process.argv.slice(2);
  const excludePrismaPlatformExtension = args.includes('--exclude-prisma-platform-extension');
  const files = args.filter((arg) => arg !== '--exclude-prisma-platform-extension');
  if (files.length !== 1 || args.length !== files.length + Number(excludePrismaPlatformExtension) || files[0].startsWith('--') || !process.env.RESTORE_DATABASE_URL) {
    throw new Error('Usage: RESTORE_DATABASE_URL=<local disposable URL> node scripts/db-restore-rehearsal.mjs <dump> [--exclude-prisma-platform-extension].');
  }
  const result = await restoreRehearsal(files[0], process.env.RESTORE_DATABASE_URL, { excludePrismaPlatformExtension });
  console.log(`Restore rehearsal passed: ${result.tables} application tables restored in one transaction.`);
  if (result.excludedEntries.length) console.log(`Excluded only Prisma platform extension TOC entries: ${JSON.stringify(result.excludedEntries)}.`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
