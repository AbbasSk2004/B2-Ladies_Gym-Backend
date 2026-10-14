/**
 * The Prisma 8 contract, re-parsed inside the test realm.
 *
 * `src/core/prisma/db.ts` imports `prisma/contract.json` directly. Under Jest's
 * ESM runtime a `.json` import is built by `jest-runtime` with the *host* realm's
 * `JSON.parse`, so the resulting object graph carries the host realm's
 * `Object.prototype` while the ESM modules around it — including the ORM 8
 * runtime — run in the VM realm. The runtime validates the contract
 * structurally (arktype), and that validation rejects cross-realm objects with
 * `ContractValidationError: ... must be scalar, valueObject, or union field
 * type`.
 *
 * Re-reading the same file here evaluates the parse inside the test realm, so
 * the contract shares the realm of the code that consumes it. Jest maps the
 * `prisma/contract.json` specifier to this module via `moduleNameMapper`;
 * production code still imports the JSON directly and is unaffected.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The path is taken from the working directory (Jest runs from the project
// root) rather than `import.meta.url`: this file is also type-checked by the
// application's `tsconfig.json`, which is `module: nodenext` in a CommonJS
// package, where `import.meta` is a `TS1470` error.
const contractSource = readFileSync(resolve(process.cwd(), 'prisma', 'contract.json'), 'utf8');

export default JSON.parse(contractSource);
