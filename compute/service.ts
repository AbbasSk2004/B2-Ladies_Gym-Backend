/**
 * Prisma Compute service declaration for the gym API.
 *
 * This file is PURE DATA. Importing it provisions nothing and starts nothing —
 * it tells Composer what this service is, what it depends on, and which built
 * file to run. `prisma deploy compute/module.ts` reads it.
 *
 * ─── THE TWO THINGS COMPOSER OWNS ────────────────────────────────────────────
 *
 * 1. THE DATABASE. `deps.db = rawPostgres()` means the connection URL is
 *    *produced by the platform*, not read from an environment variable the
 *    application has to be told about. `rawPostgres` is the correct choice over
 *    Composer's ORM-typed `postgres(...)`: this application owns its own Prisma
 *    client, its own `schema.prisma` and its own migration history, none of
 *    which the ORM-typed binding can express. See `compute/server.ts` for how
 *    the URL reaches the client, and note the operational consequence recorded
 *    in docs/deployment.md — with `rawPostgres` the migrations are OURS to
 *    apply; Composer does not run them.
 *
 * 2. THE PORT. `service.port()` is the reserved port the platform routes to.
 *    The docs are explicit that the port is outside the input schema and must
 *    never come from `process.env`.
 *
 * ─── THE BUILD ───────────────────────────────────────────────────────────────
 *
 * Composer does not build. `entry` names the output of `npm run build:compute`,
 * and with the default `dependencies: 'bundled'` the deploy copies exactly that
 * one file and ships no `node_modules` at all. Every dependency must therefore
 * be inlined — which is precisely why this project moved off the Rust query
 * engine and off the native Argon2 addon. A single un-inlined package fails at
 * boot, not at deploy.
 */

import node from '@prisma/composer/node';
import { compute, rawPostgres } from '@prisma/composer-prisma-cloud';

export default compute({
  name: 'api',

  deps: {
    db: rawPostgres(),
  },

  build: node({
    module: import.meta.url,
    entry: '../dist-compute/server.mjs',
  }),
});
