import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthenticationGuard, CsrfGuard, RolesGuard } from './auth.guards';
import { SessionService } from './session.service';

/**
 * Authentication plumbing, available everywhere.
 *
 * Guard order matters: authenticate, then authorize, then the CSRF header
 * check. Authenticating first means an anonymous request gets a clear 401
 * rather than a confusing 403 about a missing header, while a forged
 * cookie-bearing request is still rejected before it reaches a handler.
 */
@Global()
@Module({
  providers: [
    SessionService,
    { provide: APP_GUARD, useClass: AuthenticationGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
  ],
  exports: [SessionService],
})
export class AuthModule {}
