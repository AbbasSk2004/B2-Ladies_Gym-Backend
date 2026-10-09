import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Unicode-aware: "Al-Sayed" is a name, "12345" is not. Mirrors the portal. */
const NAME = /^\p{L}[\p{L}\p{M}'’\-. ]*$/u;

export class SignUpDto {
  @Transform(trim)
  @IsString()
  @Length(2, 80)
  @Matches(NAME, { message: 'isName' })
  firstName!: string;

  @Transform(trim)
  @IsString()
  @MaxLength(80)
  fatherName!: string;

  @Transform(trim)
  @IsString()
  @Length(2, 80)
  @Matches(NAME, { message: 'isName' })
  familyName!: string;

  /** The member's identity. Required. */
  @Transform(trim)
  @IsString()
  @Matches(/^[+]?[\d\s()\-.]{6,20}$/, { message: 'isPhone' })
  phone!: string;

  @IsString()
  @MinLength(8, { message: 'minLength' })
  @MaxLength(128, { message: 'maxLength' })
  password!: string;

  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  confirmPassword!: string;
}

export class SignInDto {
  /** A phone number or an email address. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(254)
  identifier!: string;

  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(128)
  password!: string;
}

export class RequestPasswordResetDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(254)
  identifier!: string;
}

export class ConfirmPasswordResetDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(254)
  identifier!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'isResetCode' })
  code!: string;

  @IsString()
  @MinLength(8, { message: 'minLength' })
  @MaxLength(128, { message: 'maxLength' })
  newPassword!: string;
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(128)
  currentPassword!: string;

  @IsString()
  @MinLength(8, { message: 'minLength' })
  @MaxLength(128, { message: 'maxLength' })
  newPassword!: string;
}

export class UpdateProfileDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 80)
  @Matches(NAME, { message: 'isName' })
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
  @Matches(NAME, { message: 'isName' })
  familyName?: string;

  /** Optional by design — a member may have no email at all. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  @IsEmail({}, { message: 'isEmail' })
  email?: string;

  /** A calendar day, "YYYY-MM-DD". */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'isDate' })
  birthDate?: string;

  @IsOptional()
  goalWeightKg?: number;
}

export class AdminSignInDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @IsNotEmpty({ message: 'isNotEmpty' })
  @MaxLength(128)
  password!: string;

  /** Required only when the admin account has a TOTP secret configured. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'isTotp' })
  totp?: string;
}

/**
 * The administrator's own details.
 *
 * Three fields, because that is what the admin has: one typed name, an email,
 * and a phone. The member form's first/father/family split is a member concern —
 * the desk knows a member's family name, and nobody needs the administrator's.
 *
 * `name` is stored in `display_name`, the column the schema reserves for "a
 * single typed name is all that is known". Writing it into `first_name` instead
 * would mean splitting a string on a space to fill three columns that nothing
 * reads separately.
 */
export class UpdateAdminProfileDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 160)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  @IsEmail({}, { message: 'isEmail' })
  email?: string;

  /**
   * Her phone is the administrator's sign-in identity, so it is re-normalised
   * and checked for a clash like any other identity change.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^[+]?[\d\s()\-.]{6,20}$/, { message: 'isPhone' })
  phone?: string;
}
