import { Module } from '@nestjs/common';
import { MembersModule } from '../members/members.module';
import { MyProgressController } from './progress.controller';
import { ProgressService } from './progress.service';

@Module({
  imports: [MembersModule],
  controllers: [MyProgressController],
  providers: [ProgressService],
  exports: [ProgressService],
})
export class ProgressModule {}
