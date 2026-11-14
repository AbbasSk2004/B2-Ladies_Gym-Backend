import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { SessionAudience, UserRole } from "../prisma/types";
import type { Request } from "express";
import { APP_CONFIG, type AppConfig } from "../config/app-config";
import { AppError } from "../errors/app-error";
import { ErrorCode } from "../errors/error-codes";
import {
  AUDIENCE,
  IS_PUBLIC,
  ROLES,
  SKIP_CSRF,
  SKIP_SESSION,
} from "./auth.decorators";
import { SessionService, type SessionUser } from "./session.service";

type GuardedRequest = Request & { user?: SessionUser };

function readMetadata<T>(
  reflector: Reflector,
  key: string,
  ctx: ExecutionContext,
): T | undefined {
  return reflector.getAllAndOverride<T>(key, [
    ctx.getHandler(),
    ctx.getClass(),
  ]);
}

/**
 * Authenticates a request and resolves the session onto `request.user`.
 *
 * The audience check is the second lock behind the separate cookies: a member
 * session presented to an admin route fails here even if the cookie names were
 * somehow confused.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = readMetadata<boolean>(this.reflector, IS_PUBLIC, ctx);
    if (isPublic && readMetadata<boolean>(this.reflector, SKIP_SESSION, ctx))
      return true;
    const request = ctx.switchToHttp().getRequest<GuardedRequest>();
    const audience: SessionAudience =
      readMetadata<SessionAudience>(this.reflector, AUDIENCE, ctx) ?? "MEMBER";

    const token = this.sessions.readToken(request, audience);

    if (isPublic) {
      // Still resolve an existing session so public routes can vary output.
      if (token) {
        const user = await this.sessions.verify(token, audience);
        if (user) request.user = user;
      }
      return true;
    }

    if (!token) throw new AppError(ErrorCode.NOT_AUTHENTICATED);

    const user = await this.sessions.verify(token, audience);
    if (!user) throw new AppError(ErrorCode.SESSION_EXPIRED);

    request.user = user;
    return true;
  }
}

/** Role check. Runs after AuthenticationGuard; ADMIN is the only elevated role. */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = readMetadata<UserRole[]>(this.reflector, ROLES, ctx);
    if (!required || required.length === 0) return true;

    const request = ctx.switchToHttp().getRequest<GuardedRequest>();
    const user = request.user;
    if (!user) throw new AppError(ErrorCode.NOT_AUTHENTICATED);

    if (!required.includes(user.role)) throw new AppError(ErrorCode.FORBIDDEN);
    return true;
  }
}

/**
 * CSRF defence for cookie-authenticated browser requests.
 *
 * `SameSite=Lax` already blocks cross-site POSTs. This is a second, independent
 * control: a custom header cannot be set by a cross-origin form post, and it
 * needs no token storage or round trip.
 *
 * Machine callers authenticate by signature and opt out explicitly.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly logger = new Logger(CsrfGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const request = ctx.switchToHttp().getRequest<Request>();

    const safeMethod = ["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (safeMethod) return true;

    if (readMetadata<boolean>(this.reflector, SKIP_CSRF, ctx)) return true;

    const provided = request.headers[this.config.csrf.headerName];
    const value = Array.isArray(provided) ? provided[0] : provided;

    if (value !== this.config.csrf.headerValue) {
      this.logger.warn(
        `CSRF header missing or wrong on ${request.method} ${request.url}`,
      );
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: "Missing or invalid request header",
        context: { reason: "csrf" },
      });
    }

    return true;
  }
}
