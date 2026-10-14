import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * The client is a module-level singleton in `./db`, so this provider needs no
 * configuration of its own — the pool reads `DATABASE_URL` and the pool-sizing
 * variables directly, which the JS driver (not the query engine) consumes.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
