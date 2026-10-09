import { Controller, Get, Query } from '@nestjs/common';
import { Audience, Roles } from '../../core/auth/auth.decorators';
import { resolvePage, type Page } from '../../core/http/pagination';
import { AuditQueryDto } from './audit-query.dto';
import { AuditService, type AuditLogView } from './audit.service';

/**
 * The audit trail.
 *
 * ADMIN only, and paginated. The log grows with every write the system makes, so
 * an unbounded read would be a slow query today and an impossible one in a year;
 * the screen pages through it instead.
 *
 * Reading the log is not itself audited. If it were, opening the screen would
 * push the entry you came to read off the first page, and the log would be
 * mostly a record of people looking at the log.
 */
@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/audit-log')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  async list(@Query() query: AuditQueryDto): Promise<Page<AuditLogView>> {
    const { page, pageSize, skip } = resolvePage(query);
    const result = await this.audit.list({
      page,
      pageSize,
      skip,
      ...(query.action ? { action: query.action } : {}),
    });

    return {
      items: result.items,
      page: result.page,
      pageSize: result.pageSize,
      total: result.total,
      hasMore: skip + result.items.length < result.total,
    };
  }
}
