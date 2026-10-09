import { Global, Module } from '@nestjs/common';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';

/**
 * The audit writer, and the screen that reads what it wrote.
 *
 * Global, because every domain module records through it. The controller is
 * registered here rather than in a domain module because the log has no domain:
 * it is the record of what all of them did.
 */
@Global()
@Module({
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
