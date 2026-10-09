import { Module } from '@nestjs/common';
import { MembersModule } from '../members/members.module';
import { ProgramsService } from './programs.service';
import { MyProgramController } from './programs.controller';

@Module({
  imports: [MembersModule],
  controllers: [MyProgramController],
  providers: [ProgramsService],
  exports: [ProgramsService],
})
export class ProgramsModule {}
