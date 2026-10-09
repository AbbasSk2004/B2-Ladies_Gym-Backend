import { Module } from '@nestjs/common';
import { LockersModule } from '../lockers/lockers.module';
import { MembersModule } from '../members/members.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { AdminAttendanceController, MyAttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';

/**
 * Visits, and the class attendance that completion writes.
 *
 * The audit's one stated edge for the floor is `attendance → lockers, members`,
 * and it is honoured literally: check-in reserves a key through `LockersService`
 * rather than reaching into its tables, and a member is admitted through
 * `MembersService` so the account-status rule has a single home.
 *
 * `MembershipsModule` is a second edge, added for the badge the desk sees on a
 * check-in. It is read-only and goes through `MembershipsService`, whose
 * `isLapsed` derivation is deliberately not re-implemented here — a second copy
 * of "has her period ended" is exactly the kind of thing that drifts.
 *
 * Nothing imports this module except `ClassesModule`, which needs it to record
 * attendance when a coach completes a session. The dependency runs one way:
 * classes → attendance → lockers/members/memberships.
 */
@Module({
  imports: [MembersModule, MembershipsModule, LockersModule],
  controllers: [AdminAttendanceController, MyAttendanceController],
  providers: [AttendanceService],
  exports: [AttendanceService],
})
export class AttendanceModule {}
