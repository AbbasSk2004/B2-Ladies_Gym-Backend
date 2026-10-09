import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';
import { PaginationQuery } from '../../../core/http/pagination';

/**
 * The desk checks a member in.
 *
 * There is no member-free variant: the desk always names her, because a walk-in
 * has no session to resolve one from. Both extras are optional — an open-gym
 * visit with no key and no class is the common case.
 */
export class CheckInDto {
  @IsUUID()
  memberId!: string;

  @IsOptional()
  @IsUUID()
  lockerKeyId?: string;

  /** Set when the visit is for a class she is attending. */
  @IsOptional()
  @IsUUID()
  classSessionId?: string;
}

/**
 * Closes a visit.
 *
 * `force` is the frontend's `forceCheckOut`, which behaved identically to an
 * ordinary check-out apart from a " (forced)" suffix on its audit label. Here it
 * sets a real column, so the difference is queryable rather than textual.
 */
export class CheckOutDto {
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

/**
 * The attendance list query.
 *
 * Extends the shared pagination so `page`/`pageSize` are validated once for
 * every list in the API. `currentlyInside` is the filter the audit names; it is
 * what the admin attendance screen and the dashboard's inside-now count both
 * need.
 */
export class AttendanceQuery extends PaginationQuery {
  /**
   * A query string, so `"true"` is the only truthy spelling that arrives. A
   * boolean transformer rather than `@Type(() => Boolean)`, which would make
   * `"false"` true.
   */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  currentlyInside?: boolean;

  @IsOptional()
  @IsUUID()
  memberId?: string;
}
