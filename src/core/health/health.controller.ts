import { Controller, Get, HttpCode, HttpStatus, Logger } from '@nestjs/common';
import { Public } from '../auth/auth.decorators';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Liveness and readiness, deliberately separate.
 *
 * `/health` never touches the database. A database outage must not make an
 * orchestrator kill a healthy process — that would turn a recoverable
 * dependency failure into an outage of its own.
 *
 * `/ready` does check the database, so traffic stops being routed to an
 * instance that cannot serve it.
 *
 * Both are unauthenticated and disclose nothing beyond up/down.
 */
@Public()
@Controller()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly prisma: PrismaService) {}

  @Get('health')
  @HttpCode(HttpStatus.OK)
  liveness(): { status: 'ok'; uptimeSeconds: number } {
    return {
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }

  @Get('ready')
  async readiness(): Promise<{ status: 'ok' | 'unavailable'; database: boolean }> {
    try {
      await this.prisma.ping();
      return { status: 'ok', database: true };
    } catch (error) {
      // Logged in full so the cause is visible; the response says only "no".
      this.logger.error(
        'Readiness check failed: database unreachable',
        error instanceof Error ? error.stack : String(error),
      );
      return { status: 'unavailable', database: false };
    }
  }
}
