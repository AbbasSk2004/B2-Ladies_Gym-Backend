import { Transform } from 'class-transformer';
import { IsBoolean, IsDateString, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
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

  @IsUUID()
  subscriptionId!: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsDateString({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkedInAt?: string;

  @IsOptional()
  @IsUUID()
  lockerKeyId?: string;

  /** Set when the visit is for a class she is attending. */
  @IsOptional()
  @IsUUID()
  classSessionId?: string;
}

/** Closes a visit at the supplied time, releasing its key atomically. */
export class CheckOutDto {
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsDateString({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkedOutAt?: string;
}

export class UpdateAttendanceDto {
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsDateString({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkedInAt?: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsDateString({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkedOutAt?: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsUUID()
  subscriptionId?: string;

  /** Open visits only. Null explicitly returns the current key. */
  @IsOptional()
  @IsUUID()
  lockerKeyId?: string | null;

  /** Completed visits only. Never reserves a physical key. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  lockerKeyLabel?: string | null;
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

  @IsOptional()
  @IsUUID()
  planId?: string;

  @IsOptional()
  @IsUUID()
  subscriptionId?: string;

  @IsOptional()
  @IsIn(['recent', 'record'])
  history?: 'recent' | 'record';

  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
