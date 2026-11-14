import {
  SetMetadata,
  createParamDecorator,
  type ExecutionContext,
} from "@nestjs/common";
import type { SessionAudience, UserRole } from "../prisma/types";
import type { Request } from "express";
import type { SessionUser } from "./session.service";

export const IS_PUBLIC = "auth:public";
export const AUDIENCE = "auth:audience";
export const ROLES = "auth:roles";
export const SKIP_CSRF = "auth:skipCsrf";
/** Only for machine routes that enforce their own signature guard. */
export const SKIP_SESSION = "auth:skipSession";

/** Route requires no session. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Which cookie this route reads. Defaults to MEMBER. */
export const Audience = (audience: SessionAudience) =>
  SetMetadata(AUDIENCE, audience);

/** Require a specific role. Authorization is always enforced server-side. */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES, roles);

/**
 * Exempt a route from the custom-header CSRF check.
 *
 * Only for machine callers that authenticate by signature, such as payment
 * and Meta webhooks. Never for anything a browser calls.
 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF, true);

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SessionUser => {
    const request = ctx
      .switchToHttp()
      .getRequest<Request & { user?: SessionUser }>();
    if (!request.user) {
      throw new Error(
        "CurrentUser used on a route without an authentication guard",
      );
    }
    return request.user;
  },
);
