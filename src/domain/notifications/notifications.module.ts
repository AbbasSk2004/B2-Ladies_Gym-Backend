import { Module } from '@nestjs/common';
import { MembersModule } from '../members/members.module';
import { MyNotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [MembersModule],
  controllers: [MyNotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
