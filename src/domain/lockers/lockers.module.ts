import { Module } from '@nestjs/common';
import { AdminLockersController } from './admin-lockers.controller';
import { LockerRepository } from './locker.repository';
import { LockersService } from './lockers.service';

/**
 * The keys.
 *
 * Self-contained: it queries `locker_keys`, `locker_assignments` and the
 * member rows it needs for a board label directly, so it depends on no other
 * domain module. `attendance` imports *this* module — the audit's one stated
 * edge for the floor — and this module never reaches back.
 */
@Module({
  controllers: [AdminLockersController],
  providers: [LockersService, LockerRepository],
  exports: [LockersService, LockerRepository],
})
export class LockersModule {}
