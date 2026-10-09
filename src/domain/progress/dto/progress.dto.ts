import { Transform, Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * One reading, keyed by the day it was taken.
 *
 * The date is the identity of the entry, which is why the endpoint is a PUT:
 * logging twice for the same day corrects the day rather than creating a second
 * row. The unique constraint on (member_id, date) makes that one statement, and
 * a read-then-write — which the frontend did — races two devices logging the
 * same morning into two rows or a lost update.
 *
 * "YYYY-MM-DD", matching how a birth date is accepted and stored elsewhere: a
 * weigh-in belongs to a calendar day, not to an instant, and accepting a
 * timestamp here would let two readings on one day land on two rows.
 */
export class LogWeightEntryDto {
  @Transform(trim)
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'isDate' })
  date!: string;

  /**
   * Kilograms. `Decimal(5,2)` in the database, converted once in the service —
   * never carried as a float into the column.
   */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(999)
  weightKg!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string | null;
}
