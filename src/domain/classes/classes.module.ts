import { Module } from '@nestjs/common';
import { MembersModule } from '../members/members.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { AdminClassesController, AdminEnrollmentsController } from './admin-classes.controller';
import { ClassPricingService } from './class-pricing.service';
import { ClassJobs } from './class.jobs';
import { ClassesService } from './classes.service';
import { MyClassesController, MyEnrollmentsController, PublicClassesController } from './classes.controller';
import { EnrollmentsService } from './enrollments.service';

/**
 * Classes and the places members take in them.
 *
 * Sessions and enrollments share a module rather than being split into
 * `classes/` and `enrollments/` as the brief sketches, because the operation
 * that matters most — taking the last place — is a single transaction that
 * locks a session row and inserts an enrollment. Two modules would either
 * duplicate that transaction or need one to own the other's table.
 *
 * `PaymentsModule` is imported for the obligation and provider seams;
 * `payments` does not import this module. A settled class payment is announced
 * through `PaymentEvents` and picked up here, the same one-directional seam
 * `memberships` uses.
 *
 * `classes` does not reach into `attendance` at all. Completing a session records
 * nothing about who turned up — that is reception's observation at the door (§7) —
 * so there is no edge between these modules in either direction.
 */
@Module({
  imports: [MembersModule, NotificationsModule, PaymentsModule],
  controllers: [
    PublicClassesController,
    MyClassesController,
    MyEnrollmentsController,
    AdminClassesController,
    AdminEnrollmentsController,
  ],
  providers: [ClassesService, EnrollmentsService, ClassPricingService, ClassJobs],
  exports: [ClassesService, EnrollmentsService, ClassPricingService],
})
export class ClassesModule {}
