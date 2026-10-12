import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Weekday } from '../../../generated/prisma/client';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;

/**
 * The programme's name.
 *
 * `Length(1, 120)` matches the column: a name is `VarChar(120)`, so an over-long
 * one is a field-level 422 rather than a database error the member cannot read.
 */
export class SetProgramNameDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name!: string;
}

/**
 * A day, as the member describes it.
 *
 * `weekday` is required because a day with no weekday cannot be placed on the
 * week strip; the model allows two days to share one, so this is not a
 * uniqueness claim — it is just what the row needs to render.
 */
export class WorkoutDayDto {
  @IsIn(WEEKDAYS, { message: 'isIn' })
  weekday!: Weekday;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  title!: string;
}

/**
 * One exercise.
 *
 * `sets` and `reps` mirror the CHECK constraints (`> 0`) so the member gets a
 * field-level message instead of a constraint violation. `weightKg` is a
 * *number* on the wire and stored as a decimal string — the conversion happens
 * once, in the service, so nothing downstream has to remember which it is.
 */
export class ExerciseDto {
  @Transform(trim)
  @IsString()
  @Length(1, 160)
  name!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  sets!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  reps!: number;

  /**
   * Bodyweight work has no load, so `null` is a real value rather than an
   * omission. `@IsOptional()` skips both `null` and `undefined`, and the service
   * treats them the same — a missing figure clears the column.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999)
  weightKg?: number | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}
