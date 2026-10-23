import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PaginationQuery } from '../../../core/http/pagination';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const uppercase = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export class AdminMemberQueryDto extends PaginationQuery {
  @IsOptional()
  @Transform(uppercase)
  @IsIn(['ACTIVE', 'SUSPENDED', 'ARCHIVED'], { message: 'isIn' })
  status?: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
}

export class CreateMemberDto {
  /**
   * How the desk writes her name, in one string.
   *
   * The columns hold three parts, because a member's family name is something
   * the gym actually uses. The desk's form types one name, and splitting it here
   * would lose the difference between "Layla Haddad" and "Layla Al Haddad". So
   * the exact string is stored as the display name — which is what every screen
   * shows — and the parts are a best-effort index built from it.
   *
   * Optional: a caller that knows the parts may send them and leave this out.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(160)
  displayName?: string;

  @Transform(trim)
  @IsString()
  @Length(2, 80)
  firstName!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  fatherName?: string;

  @Transform(trim)
  @IsString()
  @Length(2, 80)
  familyName!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^[+]?[\d\s()\-.]{6,20}$/, { message: 'isPhone' })
  phone!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  email?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(32)
  emergencyContact?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @Type(() => Number)
  @Min(20)
  @Max(400)
  goalWeightKg?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'isDate' })
  birthDate?: string;
}

export class SetMemberStatusDto {
  @IsIn(['ACTIVE', 'SUSPENDED', 'ARCHIVED'], { message: 'isIn' })
  status!: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
}

/**
 * A desk correction to a member's record.
 *
 * Every field is optional: the desk edit form sends the whole record, but a
 * partial payload from another caller must not blank the fields it did not
 * mention. Omitted means "leave it alone", not "set it to null".
 *
 * `birthYear` rather than a date because that is what the desk knows — she says
 * she is 34, not that she was born on a particular Tuesday. `birthYear` and
 * `birthDate` are mutually exclusive in the database (a CHECK enforces it), so
 * writing a year clears any date that was there.
 */
export class UpdateMemberDto {
  /**
   * The desk's exact name string. See `CreateMemberDto.displayName`.
   *
   * When this is sent the parts below are ignored for DISPLAY and kept only as a
   * search index, so correcting a name never re-splits it.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(160)
  displayName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 80)
  firstName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  fatherName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 80)
  familyName?: string;

  /**
   * Her phone is her identity and her way back in, so changing it is a real
   * operation: it is re-normalised, checked for a clash, and written to both
   * columns inside the same transaction.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^[+]?[\d\s()\-.]{6,20}$/, { message: 'isPhone' })
  phone?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  email?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(32)
  emergencyContact?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @Type(() => Number)
  @Min(20)
  @Max(400)
  goalWeightKg?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1900)
  @Max(2100)
  birthYear?: number;
}

export class RequestMembershipDto {
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  planId!: string;

  @IsIn(['CASH', 'WHISH'], { message: 'isIn' })
  method!: 'CASH' | 'WHISH';
}

export class AdminCreateMembershipDto extends RequestMembershipDto {
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  memberId!: string;
}

/**
 * The memberships screen's query.
 *
 * Both filters are applied by the database. With the list paginated, filtering
 * the rows the browser happens to hold would answer "show me the pending ones"
 * with "here are the pending ones on this page", which is the wrong answer
 * rather than a slow one.
 */
export class AdminSubscriptionQueryDto extends PaginationQuery {
  @IsOptional()
  @Transform(uppercase)
  @IsIn(['PENDING_PAYMENT', 'PENDING_APPROVAL', 'ACTIVE', 'EXPIRED', 'CANCELLED'], {
    message: 'isIn',
  })
  status?: 'PENDING_PAYMENT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'EXPIRED' | 'CANCELLED';

  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsUUID()
  planId?: string;
}
