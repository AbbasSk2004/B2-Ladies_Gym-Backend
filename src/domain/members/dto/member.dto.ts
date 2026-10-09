import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, Length, Matches, MaxLength, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class CreateMemberDto {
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
