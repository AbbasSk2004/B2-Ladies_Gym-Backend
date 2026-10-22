import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { normalizeSearch } from '../util/normalize';

/**
 * Shared list query.
 *
 * Every list endpoint is paginated. An unbounded array is both a performance
 * problem and a data-exposure one: the admin member list would otherwise return
 * every member's phone number to a browser showing ten of them.
 */
export class PaginationQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? normalizeSearch(value) : value))
  @IsString()
  @MaxLength(120)
  q?: string;
}

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export function resolvePage(query: PaginationQuery): { page: number; pageSize: number; skip: number } {
  const page = Number.isSafeInteger(query.page) && query.page! > 0 ? query.page! : 1;
  const pageSize = Number.isSafeInteger(query.pageSize)
    ? Math.max(1, Math.min(query.pageSize!, MAX_PAGE_SIZE))
    : DEFAULT_PAGE_SIZE;
  return { page, pageSize, skip: (page - 1) * pageSize };
}
