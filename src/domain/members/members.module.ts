import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { AutomationModule } from '../automation/automation.module';

@Module({
  imports: [IdentityModule, AutomationModule],
  controllers: [MembersController],
  providers: [MembersService],
  exports: [MembersService],
})
export class MembersModule {}
