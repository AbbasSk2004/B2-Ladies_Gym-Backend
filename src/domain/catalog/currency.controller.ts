import { Controller, Get } from '@nestjs/common';
import { Public } from '../../core/auth/auth.decorators';
import { PrismaService } from '../../core/prisma/prisma.service';

/**
 * The currencies this system can hold money in.
 *
 * Two fields per row, and both are facts rather than content: `USD` has two
 * decimal places, `LBP` has none. A client that has an amount in minor units
 * needs the exponent to print it, and this is where it comes from rather than
 * from a table of rates kept on the client — which would be a second place the
 * same fact is written down, and therefore a second place it can be wrong.
 *
 * Public because it is reference data with nothing private in it, and the
 * public website needs it for the same reason the admin does.
 */
@Public()
@Controller('currencies')
export class CurrencyController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(): Promise<{ code: string; exponent: number }[]> {
    const rows = await this.prisma.orm.public.Currencies
      .select('code', 'exponent')
      .orderBy((currency) => currency.code.asc())
      .all();
    return rows.map((row) => ({ code: row.code, exponent: row.exponent }));
  }
}
