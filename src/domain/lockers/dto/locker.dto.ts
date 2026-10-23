import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import type { LockerState } from '../../../core/prisma/types';
import { PaginationQuery } from '../../../core/http/pagination';
import { normalizeSearch } from '../../../core/util/normalize';
import type { LockerStatus } from '../views';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class LockersQuery extends PaginationQuery {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? normalizeSearch(value) : value))
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @Transform(({ value }) => (value === 'OCCUPIED' ? 'IN_USE' : value))
  @IsIn(['AVAILABLE', 'IN_USE', 'OUT_OF_SERVICE'], { message: 'isIn' })
  status?: LockerStatus;
}

/**
 * A key label is what is written on the physical fob, so it is stored verbatim
 * after trimming. It is a `VarChar(32)` in the database and unique — the
 * uniqueness is the (label → 409) path, not a pre-flight read.
 */
export class CreateLockerDto {
  @Transform(trim)
  @IsString()
  @Length(1, 32)
  label!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(255)
  note?: string;
}

export class UpdateLockerDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 32)
  label?: string;

  /**
   * `null` clears the note, which is why the field accepts it: `@IsOptional()`
   * skips validation for both `null` and `undefined`, and the service
   * distinguishes "absent" from "explicitly cleared".
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(255)
  note?: string | null;
}

/**
 * Withdrawing a key from service, or returning it.
 *
 * `IN_USE` is deliberately absent, as it is on the model: it is not a state a
 * person can set, it is what an open assignment means (§21). A DTO that could
 * ask for it would let the desk hand out a key that is already out.
 */
export class SetLockerStateDto {
  @IsIn(['AVAILABLE', 'OUT_OF_SERVICE'], { message: 'isIn' })
  state!: LockerState;
}

/** The desk ties a key to a visit, never to a member directly. */
export class AssignLockerDto {
  @IsUUID()
  attendanceId!: string;
}
