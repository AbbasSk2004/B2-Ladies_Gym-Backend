import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { HealthController } from '../src/core/health/health.controller';
import type { PrismaService } from '../src/core/prisma/prisma.service';

/**
 * The readiness probe.
 *
 * Small enough to look trivial, and the one endpoint whose failure mode is
 * invisible in the application: a probe that reports "not ready" in its BODY
 * while answering 200 is read as ready by every orchestrator and load balancer,
 * which then keep routing traffic to an instance that cannot serve it. The
 * status code is the contract; the body is for a human with curl.
 */
describe('readiness', () => {
  const responseWith = (): { response: Response; statuses: number[] } => {
    const statuses: number[] = [];
    const response = {
      status(code: number) {
        statuses.push(code);
        return this;
      },
    } as unknown as Response;
    return { response, statuses };
  };

  it('answers 200 while the database is reachable', async () => {
    const controller = new HealthController({
      ping: async () => undefined,
    } as unknown as PrismaService);
    const { response, statuses } = responseWith();

    await expect(controller.readiness(response)).resolves.toEqual({
      status: 'ok',
      database: true,
    });
    // Nothing set explicitly, so Nest's default 200 stands.
    expect(statuses).toEqual([]);
  });

  it('answers 503 — not 200 — when the database is not', async () => {
    const controller = new HealthController({
      ping: async () => {
        throw new Error('connection refused');
      },
    } as unknown as PrismaService);
    const { response, statuses } = responseWith();

    await expect(controller.readiness(response)).resolves.toEqual({
      status: 'unavailable',
      database: false,
    });
    expect(statuses).toEqual([HttpStatus.SERVICE_UNAVAILABLE]);
  });

  it('never reaches the database to answer liveness', () => {
    const controller = new HealthController({
      ping: async () => {
        throw new Error('liveness must not touch the database');
      },
    } as unknown as PrismaService);

    // A database outage must not make an orchestrator kill a healthy process:
    // that turns a recoverable dependency failure into an outage of its own.
    expect(controller.liveness().status).toBe('ok');
  });
});
