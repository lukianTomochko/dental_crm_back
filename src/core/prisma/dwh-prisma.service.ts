import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * =====================================================================
 * DWH PRISMA CLIENT
 * =====================================================================
 * A SECOND, independent `PrismaClient` instance pointed at the ROLAP
 * data warehouse (a physically separate SQL Server database).
 *
 * Architectural notes
 * -------------------
 *  - The OLTP `PrismaService` provides typed delegates against
 *    `prisma/schema.prisma`. We deliberately do NOT add the DWH
 *    star-schema models there — the OLTP schema would balloon and
 *    `prisma migrate` runs would touch the DWH.
 *
 *  - The fully "Prisma-typed" alternative is to keep a SECOND schema
 *    file (e.g. `prisma/schema.dwh.prisma`) with `output =
 *    "../node_modules/.prisma/dwh"` and import the generated client
 *    via `import { PrismaClient as DwhPrismaClient } from
 *    '@prisma/dwh-client'`. That gives us typed delegates over
 *    `Fact_*` / `Dim_*` tables. We've chosen the lighter-weight
 *    approach below: ONE `PrismaClient` constructor with a different
 *    `datasourceUrl`, used exclusively through `$queryRaw` for the
 *    star-schema aggregations the user described
 *    (window functions, growth rates, etc. don't fit cleanly into
 *    the ORM anyway). When/if you decide to introduce the second
 *    schema, this service is the only file that needs to change —
 *    the controller and module wiring stay the same.
 *
 *  - Connection string: `DATABASE_URL_DWH` env var. Falls back to the
 *    OLTP url if absent so dev environments without a separate DWH
 *    don't crash on boot; raw queries against missing tables still
 *    surface a clean error to the controller layer.
 *
 *  - This service uses ONLY `$queryRaw` / `$executeRaw`. Calling
 *    typed delegates on this instance would query the OLTP schema's
 *    tables against the DWH database, which is NOT what we want.
 * =====================================================================
 */
@Injectable()
export class DwhPrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DwhPrismaService.name);

  constructor() {
    super({
      datasourceUrl:
        process.env.DATABASE_URL_DWH ||
        process.env.DATABASE_URL, // safe fallback — see header
      log: ['error', 'warn'],
    });
  }

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log('DWH Prisma client connected');
    } catch (err) {
      // Don't crash app startup — analytics is non-critical and we
      // want the rest of the system online even if the DWH is down.
      this.logger.error(`DWH connect failed: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
