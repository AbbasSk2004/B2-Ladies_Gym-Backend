import { IsIn, IsOptional } from 'class-validator';
import { AuditAction } from '../../generated/prisma/client';
import { PaginationQuery } from '../http/pagination';

/**
 * The audit screen's query.
 *
 * The action filter is applied by the DATABASE, not by the screen. With the list
 * paginated, filtering the page the browser happens to hold would answer "show
 * me the sign-ins" with "here are the sign-ins that happen to be on page 2",
 * which is a wrong answer rather than a slow one.
 *
 * The allowed values are read from the Prisma enum, so a new action cannot be
 * added without it becoming filterable — and a typo is a 422 rather than a query
 * that silently returns nothing.
 */
const AUDIT_ACTIONS = Object.keys(AuditAction) as [string, ...string[]];

export class AuditQueryDto extends PaginationQuery {
  @IsOptional()
  @IsIn(AUDIT_ACTIONS, { message: 'isIn' })
  action?: keyof typeof AuditAction;
}
