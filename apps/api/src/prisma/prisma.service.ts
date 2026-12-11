import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { CloudSqlPool } from "../database/cloud-sql-pool";

export const CLOUD_SQL_POOL = Symbol("CLOUD_SQL_POOL");

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Optional() @Inject(CLOUD_SQL_POOL) private readonly cloudSqlPool: CloudSqlPool | null = null
  ) {
    // With a Cloud SQL pool, Prisma talks to Postgres through the pg driver adapter instead of
    // its own engine connection, so DATABASE_URL is not used for queries.
    super(cloudSqlPool ? { adapter: new PrismaPg(cloudSqlPool.pool) } : undefined);
  }

  async onModuleInit() {
    const start = Date.now();
    const mode = this.cloudSqlPool ? "cloud-sql-connector" : "database-url";
    console.log(`[prisma] connect start (${mode})`);
    try {
      await this.$connect();
      console.log(`[prisma] connect ok in ${Date.now() - start}ms`);
    } catch (error) {
      console.error("[prisma] connect failed", error);
      throw error;
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
    await this.cloudSqlPool?.close();
  }
}
