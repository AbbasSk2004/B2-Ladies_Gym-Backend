import { Module } from '@nestjs/common';
import { AdminAuthController } from './admin-auth.controller';
import { AdminProfileController } from './admin-profile.controller';
import { AuthController, MeController } from './auth.controller';
import { MemberAccountsService } from './member-accounts.service';
import { IdentityService } from './identity.service';
import { AutomationModule } from '../automation/automation.module';

@Module({
  imports: [AutomationModule],
  controllers: [AuthController, MeController, AdminAuthController, AdminProfileController],
  providers: [IdentityService, MemberAccountsService],
  exports: [IdentityService, MemberAccountsService],
})
export class IdentityModule {}
