import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { ExpressAdapter } from "@nestjs/platform-express";
import express from "express";
import { AppModule } from "../src/app.module";
import { CLOUD_SQL_POOL } from "../src/prisma/prisma.service";
import type { CloudSqlPool } from "../src/database/cloud-sql-pool";
import { rememberVercelOidcToken } from "../src/database/vercel-oidc-token";

const expressApp = express();
// One bootstrap per instance: with Fluid compute, concurrent first requests must share it,
// otherwise each builds its own Nest app, Cloud SQL connector and connection pool.
let appPromise: Promise<BootstrappedApp> | null = null;

interface BootstrappedApp {
  readonly handle: express.Express;
  readonly cloudSql: CloudSqlPool | null;
}

function hostFromUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  try {
    return new URL(value).host;
  } catch {
    return "invalid";
  }
}

function logEnvSummary() {
  console.log("[bootstrap] env summary", {
    nodeEnv: process.env.NODE_ENV ?? "unset",
    vercelEnv: process.env.VERCEL_ENV ?? "unset",
    region: process.env.VERCEL_REGION ?? "unset",
    databaseHost: process.env.CLOUD_SQL_INSTANCE
      ? `cloud-sql:${process.env.CLOUD_SQL_INSTANCE}`
      : hostFromUrl(process.env.DATABASE_URL),
    rpcHost: hostFromUrl(process.env.RPC_URL),
    chainId: process.env.CHAIN_ID ?? "unset",
    shastaInboxAddressSet: Boolean(
      process.env.SHASTA_INBOX_ADDRESS ?? process.env.TAIKO_INBOX_ADDRESS
    )
  });
}

async function bootstrap(): Promise<BootstrappedApp> {
  const start = Date.now();
  logEnvSummary();
  console.log("[bootstrap] starting Nest app");

  try {
    const app = await NestFactory.create(AppModule, new ExpressAdapter(expressApp), {
      logger: ["error", "warn"],
      // Default true calls process.exit on an init failure (e.g. a transient STS or SQL Admin
      // error while building the Cloud SQL pool); throw instead so the next request retries.
      abortOnError: false
    });

    app.enableCors();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true
      })
    );

    console.log("[bootstrap] initializing Nest app");
    await app.init();
    console.log(`[bootstrap] Nest app ready in ${Date.now() - start}ms`);
    return { handle: expressApp, cloudSql: app.get<CloudSqlPool | null>(CLOUD_SQL_POOL) };
  } catch (error) {
    console.error("[bootstrap] Nest app failed to initialize", error);
    throw error;
  }
}

export default async function handler(req: express.Request, res: express.Response) {
  // Keep the freshest OIDC token for the Cloud SQL connector's background refreshes.
  rememberVercelOidcToken(req.headers["x-vercel-oidc-token"]);
  if (!appPromise) {
    appPromise = bootstrap().catch((error: unknown) => {
      appPromise = null; // let the next request retry instead of caching the failure
      throw error;
    });
  }

  const app = await appPromise;
  // Uses the OIDC token from this request when the connector certificate needs renewing.
  await app.cloudSql?.ensureFresh();
  return app.handle(req, res);
}
