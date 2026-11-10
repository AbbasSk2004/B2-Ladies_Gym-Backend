import { Module } from "@nestjs/common";
import { CatalogModule } from "../catalog/catalog.module";
import { MembersModule } from "../members/members.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { PaymentsModule } from "../payments/payments.module";
import { WhatsAppModule } from "../whatsapp/whatsapp.module";
import { MembershipJobs } from "./membership.jobs";
import { MembershipsService } from "./memberships.service";
import { AutomationModule } from '../automation/automation.module';
import {
  AdminMembershipsController,
  MySubscriptionsController,
} from "./subscriptions.controller";

@Module({
  imports: [
    CatalogModule,
    MembersModule,
    PaymentsModule,
    NotificationsModule,
    WhatsAppModule,
    AutomationModule,
  ],
  controllers: [MySubscriptionsController, AdminMembershipsController],
  providers: [MembershipsService, MembershipJobs],
  exports: [MembershipsService],
})
export class MembershipsModule {}
