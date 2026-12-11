import { Module } from "@nestjs/common";
import { loadCloudSqlConfig } from "../database/cloud-sql-config";
import { createCloudSqlPool } from "../database/cloud-sql-pool";
import { CLOUD_SQL_POOL, PrismaService } from "./prisma.service";

@Module({
  providers: [
    {
      provide: CLOUD_SQL_POOL,
      useFactory: async () => {
        const config = loadCloudSqlConfig();
        return config ? createCloudSqlPool(config) : null;
      }
    },
    PrismaService
  ],
  exports: [PrismaService]
})
export class PrismaModule {}
