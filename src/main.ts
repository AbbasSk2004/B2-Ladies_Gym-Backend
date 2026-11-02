// Must be first: it populates `process.env` before any module that reads it at
// load time — notably the connection pool in `core/prisma/db.ts` — is evaluated.
import "./core/config/load-env";

import { Logger, RequestMethod, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import { json, type Request } from "express";
import helmet from "helmet";
import { AppModule } from "./app.module";
import { APP_CONFIG, redacted, type AppConfig } from "./core/config/app-config";
import { AllExceptionsFilter } from "./core/errors/all-exceptions.filter";
import { requestIdMiddleware } from "./core/http/request-id.middleware";
import { validationExceptionFactory } from "./core/http/validation.factory";

/** Requests larger than this are refused before they reach a handler. */
const BODY_LIMIT = "512kb";
const WHATSAPP_BODY_LIMIT = "16mb";

/**
 * Applies every cross-cutting concern to an application instance.
 *
 * Exported so the integration tests exercise the SAME pipeline as production:
 * request ids, helmet, CORS, the global prefix, the validation pipe and the
 * exception filter. A test that assembled its own pipeline would pass while
 * production rejected the same request.
 */
export function configureApp(
  app: NestExpressApplication,
  config: AppConfig,
): void {
  app.use(requestIdMiddleware);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: "same-site" },
      referrerPolicy: { policy: "no-referrer" },
      hsts: config.isProduction
        ? { maxAge: 31_536_000, includeSubDomains: true }
        : false,
    }),
  );

  app.use(cookieParser());
  // Coexistence history batches can contain thousands of messages. Capture
  // their exact signed bytes with a bounded parser before the browser API's
  // smaller parser; already-parsed bodies are skipped by that parser.
  const whatsappJson = json({
    limit: WHATSAPP_BODY_LIMIT,
    verify: (request, _response, body) => {
      (request as Request & { rawBody: Buffer }).rawBody = body;
    },
  });
  app.use(
    (
      request: Request,
      response: import("express").Response,
      next: import("express").NextFunction,
    ) => {
      if (request.method === "POST" && request.path === "/api/whatsapp/webhook")
        return whatsappJson(request, response, next);
      next();
    },
  );
  app.useBodyParser("json", { limit: BODY_LIMIT });
  app.useBodyParser("urlencoded", { limit: BODY_LIMIT, extended: true });

  app.enableCors({
    origin: config.cors.allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Idempotency-Key",
      config.csrf.headerName,
      "x-request-id",
    ],
    exposedHeaders: ["x-request-id"],
    maxAge: 600,
  });

  app.setGlobalPrefix("api/v1", {
    exclude: [
      { path: "health", method: RequestMethod.GET },
      { path: "ready", method: RequestMethod.GET },
      // Meta's callback URL is intentionally stable outside the versioned API.
      { path: "api/whatsapp/webhook", method: RequestMethod.GET },
      { path: "api/whatsapp/webhook", method: RequestMethod.POST },
    ],
  });

  /**
   * `whitelist` + `forbidNonWhitelisted` is the mass-assignment defence: a body
   * carrying an undeclared field is rejected outright rather than ignored.
   */
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
      stopAtFirstError: false,
      exceptionFactory: validationExceptionFactory,
      validationError: { target: false, value: false },
    }),
  );

  app.useGlobalFilters(new AllExceptionsFilter());

  app.enableShutdownHooks();

  /**
   * How far to believe `X-Forwarded-For`.
   *
   * Prisma Compute routes external HTTP to this process through a platform
   * router, so without this every request would appear to come from that router
   * and one client could exhaust a rate-limit bucket for everybody.
   *
   * The value is a HOP COUNT, never `true`. `trust proxy: true` believes the
   * whole header, and the header is client-supplied: one request with
   * `X-Forwarded-For: 1.2.3.4` would then be counted against a bucket of its own
   * choosing, which is a rate-limit bypass rather than a rate limit. Express
   * counts hops from the socket inwards — with a count of 1 it discards the
   * rightmost entry (the address the router appended) and takes the next one,
   * which is the address that router actually saw. A forged entry is therefore
   * ignored rather than believed, and `req.ip` and `req.ips[0]` — the value
   * `ThrottlerGuard` keys on — agree.
   *
   * The one number that is wrong is the one that does not match the deployment:
   * too low and every client shares the router's bucket, too high and a forged
   * entry becomes the client address. `TRUST_PROXY_HOPS` exists so the operator
   * can correct it from the Console, and docs/deployment.md §10 describes how to
   * confirm it against a real deployment.
   */
  app.getHttpAdapter().getInstance().set("trust proxy", config.trustProxyHops);
}

/**
 * Boots the application.
 *
 * Exported because there are two entry points: this one when the process owns
 * its own configuration (`node dist/src/main`, and the integration tests), and
 * `compute/server.ts` when Prisma Compute supplies the port and the database as
 * dependencies. Both must produce the identical application, so the pipeline is
 * assembled here once.
 */
export async function bootstrap(): Promise<NestExpressApplication> {
  const logger = new Logger("Bootstrap");

  // `rawBody` is required to verify payment and Meta webhook signatures:
  // a signature is computed over the exact bytes received, so the parsed object
  // cannot be used to check it.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bufferLogs: false,
  });

  const config = app.get<AppConfig>(APP_CONFIG);
  configureApp(app, config);

  logger.log(`Environment: ${config.env}  topology: ${config.topology}`);
  logger.log(`Config: ${JSON.stringify(redacted(config))}`);

  // '::' rather than '0.0.0.0': a dual-stack bind answers both address
  // families, so `localhost` reaches this server whether the machine resolves it
  // to 127.0.0.1 or to ::1. `0.0.0.0` is IPv4 only, and on a machine whose hosts
  // file points `localhost` at ::1 the connection is refused with no hint as to
  // why — a browser hides nothing here, unlike curl, which quietly retries IPv4.
  //
  // A host may be supplied instead. Prisma Compute routes external HTTP to the
  // VM and a loopback-only listener would be unreachable there, so
  // `compute/server.ts` passes '0.0.0.0' explicitly.
  await app.listen(config.port, config.host);
  logger.log(
    `Listening on ${config.apiUrl} (host ${config.host}, port ${config.port})`,
  );
  return app;
}

// Only run when executed directly, so importing this file from a test does not
// start a server.
if (require.main === module) {
  void bootstrap();
}
