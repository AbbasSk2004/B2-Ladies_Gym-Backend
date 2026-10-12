import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { ClassSessionStatus, PaymentMethod } from '../../../generated/prisma/client';
import { PaginationQuery } from '../../../core/http/pagination';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Bilingual copy, as every user-visible string in this system is stored. */
export class LocalizedTextDto {
  @Transform(trim)
  @IsString()
  @Length(1, 200)
  en!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 200)
  ar!: string;
}

export class LocalizedLongTextDto {
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  en!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  ar!: string;
}

export class CreateClassDto {
  @ValidateNested()
  @Type(() => LocalizedTextDto)
  title!: LocalizedTextDto;

  @ValidateNested()
  @Type(() => LocalizedLongTextDto)
  description!: LocalizedLongTextDto;

  @ValidateNested()
  @Type(() => LocalizedTextDto)
  coachLabel!: LocalizedTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => LocalizedTextDto)
  location?: LocalizedTextDto;

  @IsISO8601()
  startsAt!: string;

  @IsInt()
  @Min(1)
  @Max(600)
  durationMinutes!: number;

  @IsISO8601()
  enrollmentDeadline!: string;

  @IsInt()
  @Min(1)
  @Max(500)
  minParticipants!: number;

  @IsInt()
  @Min(1)
  @Max(500)
  maxParticipants!: number;

  /**
   * Money as a decimal string.
   *
   * Never a JSON number: LBP has exponent 0, so a real amount is a large
   * integer that a float would silently round. The same reason every amount
   * this API emits is a string.
   */
  @Transform(trim)
  @Matches(/^\d{1,18}$/, { message: 'isMoney' })
  priceMinor!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @Length(3, 3)
  currencyCode!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

/**
 * A partial edit.
 *
 * `status` is deliberately absent: status moves only through the dedicated
 * endpoint, so a PATCH cannot confirm or complete a class as a side effect of
 * editing its title.
 */
export class UpdateClassDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => LocalizedTextDto)
  title?: LocalizedTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => LocalizedLongTextDto)
  description?: LocalizedLongTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => LocalizedTextDto)
  coachLabel?: LocalizedTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => LocalizedTextDto)
  location?: LocalizedTextDto;

  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(600)
  durationMinutes?: number;

  @IsOptional()
  @IsISO8601()
  enrollmentDeadline?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  minParticipants?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxParticipants?: number;

  @IsOptional()
  @Transform(trim)
  @Matches(/^\d{1,18}$/, { message: 'isMoney' })
  priceMinor?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @Length(3, 3)
  currencyCode?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class SetClassStatusDto {
  @IsIn(['OPEN', 'CONFIRMED', 'CANCELLED', 'COMPLETED'], { message: 'isIn' })
  status!: Exclude<ClassSessionStatus, 'DRAFT'>;
}

export class EnrollInClassDto {
  @IsUUID()
  classSessionId!: string;
}

export class ChooseEnrollmentMethodDto {
  @IsIn(['CASH', 'WHISH'], { message: 'isIn' })
  method!: PaymentMethod;

  /** Where the provider should return the member. Checked against CORS origins. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2048)
  returnUrl?: string;
}

export class AdminAddEnrollmentDto {
  @IsUUID()
  memberId!: string;

  @IsOptional()
  @IsIn(['CASH', 'WHISH'], { message: 'isIn' })
  method?: PaymentMethod;
}

/**
 * The enrollments screen's query.
 *
 * Both filters are applied by the database — see the note on
 * `AdminSubscriptionQueryDto`: filtering a page in the browser gives a wrong
 * answer, not a slow one.
 */
export class AdminEnrollmentQueryDto extends PaginationQuery {
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsUUID()
  memberId?: string;
}
