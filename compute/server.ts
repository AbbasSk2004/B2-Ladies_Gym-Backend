/**
 * Prisma Compute entry point.
 *
 * This is the file `npm run build:compute` bundles and Composer boots. It is a
 * thin adapter, not a second application: it receives from Composer the two
 * values the platform owns — the port and the database URL — hands them to the
 * existing configuration layer, and calls the same `bootstrap()` that
 * `node dist/src/main` calls. There is one application; only its front door
 * differs.
 *
 * WHY THE VALUES ARE HANDED OVER RATHER THAN CONSUMED DIRECTLY
 *
 * Composer's principle is that application code never reads its environment.
 * The strict form of that would mean rewriting `app-config.ts` — roughly forty
 * validated variables, plus each module's injection — into a Composer input
 * schema. That is a large change to the layer that decides cookie security,
 * CORS and sessions, for no gain in correctness, and it would have to keep
 * working for the local, test and self-hosted paths as well.
 *
 * So the seam is drawn here instead, at the one place that knows which platform
 * it is running on. Everything downstream is unchanged and still validated once,
 * at boot, by `loadConfiguration()` — a missing or malformed variable still
 * fails fast with a precise message rather than at 11pm inside a request.
 *
 * WHAT IS *NOT* SET HERE
 *
 * CORS origins, cookie settings, the revalidation secret, session lifetimes and
 * the payment provider are configuration, not dependencies, and are supplied as
 * platform environment variables for the branch (`prisma project env add`).
 * They are deliberately not defaulted here: a deployment that forgets one must
 * fail loudly at boot rather than silently serve with a development value.
 */

// Must precede `../src/main`: it binds the platform's database URL before the
// connection pool reads it. See platform-env.ts.
import "./platform-env.ts";

import { bootstrap } from "../src/main";
import service from "./service.ts";
import { KeepAwakeGuard } from "@prisma/compute";
import type { Server } from "node:http";
import { APP_CONFIG, type AppConfig } from "../src/core/config/app-config";

// The database is a dependency, so its URL arrives from the platform rather
// than from configuration. See compute/service.ts for why this service uses
// `rawPostgres()` and therefore owns applying its own migrations.
// (`DATABASE_URL` itself is set by platform-env.ts, above, for ordering.)

// The reserved port. Never `process.env.PORT` — Composer reserves the name and
// the value exists only at deploy.
process.env["PORT"] = String(service.port());

// Compute routes external HTTP to the VM. A loopback-only listener would be
// unreachable, so the dual-stack default used locally does not apply here.
process.env["HOST"] = "0.0.0.0";

/**
 * Scale-to-zero closes idle database connections, which surfaces as
 * `ECONNRESET` on the first query after an idle period. The pool recovers from
 * that on its own, but only if the process is still alive to retry: a
 * `pg` pool emits errors on idle clients, and an unhandled `'error'` event on
 * an EventEmitter throws. Logging and continuing turns a recoverable dropped
 * connection into a slow request instead of a crash loop.
 *
 * These handlers are registered here rather than at module scope in the app so
 * they apply to the deployed process only, leaving local and test runs to fail
 * loudly on a genuinely unhandled error.
 */
process.on("uncaughtException", (error) => {
  console.error("[compute] uncaughtException", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("[compute] unhandledRejection", reason);
});

const app = await bootstrap();

// Transitional calendar/recovery jobs still need an awake process. Preserve
// this guard until a reliable replacement execution trigger has been selected
// and verified for every remaining timed job. Event drains use scoped waitUntil.
// Future task storage alone does not justify releasing this lifetime guard.
if (app.get<AppConfig>(APP_CONFIG).jobs.enabled) {
  const guard = new KeepAwakeGuard();
  const release = () => guard.release();
  app.getHttpServer<Server>().once("close", release);
  process.once("SIGTERM", release);
  process.once("SIGINT", release);
}
