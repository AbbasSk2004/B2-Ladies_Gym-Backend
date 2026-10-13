/**
 * Root module — the App.
 *
 * `prisma deploy compute/module.ts` and `prisma dev compute/module.ts` take this
 * file. It provisions the resources the app needs and wires them to the service
 * that consumes them; the compiler checks every wire, so a mismatch here is a
 * `tsc` failure rather than a deploy-time surprise.
 *
 * The root module name is also the Prisma project name. Keep it aligned with
 * the existing Console project; root names permit hyphens.
 *
 * NAMING. Provision ids and declared node names must be ASCII letters and
 * digits only, and a provision id must be at least three characters. `db` would
 * be rejected by the platform for being too short, which is why the resource is
 * named `database` — the name is load-bearing, not cosmetic.
 */

import { module } from '@prisma/composer';
import { rawPostgres } from '@prisma/composer-prisma-cloud';
import apiService from './service.ts';

export default module('b2-ladies-gym-backend', ({ provision }) => {
  const database = provision(rawPostgres({ name: 'database' }));

  provision(apiService, { deps: { db: database } });
});
