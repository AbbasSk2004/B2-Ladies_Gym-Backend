import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';

@Module({
  imports: [IdentityModule],
  controllers: [MembersController],
  providers: [MembersService],
  exports: [MembersService],
})
export class MembersModule {}
