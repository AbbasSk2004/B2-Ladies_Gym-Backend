import { Module } from '@nestjs/common';
import { AdminAuthController } from './admin-auth.controller';
import { AuthController, MeController } from './auth.controller';
import { IdentityService } from './identity.service';

@Module({
  controllers: [AuthController, MeController, AdminAuthController],
  providers: [IdentityService],
  exports: [IdentityService],
})
export class IdentityModule {}
