import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { attachDatabasePool } from "@vercel/functions";
import { AuthClient, ExternalAccountClient } from "google-auth-library";
import { Client, Pool } from "pg";
import type { Duplex } from "stream";
import type { CloudSqlConfig, WorkloadIdentityConfig } from "./cloud-sql-config";
import { currentVercelOidcToken } from "./vercel-oidc-token";

export function buildExternalAccountJson(wif: WorkloadIdentityConfig) {
  return {
    type: "external_account" as const,
    audience: `//iam.googleapis.com/projects/${wif.projectNumber}/locations/global/workloadIdentityPools/${wif.poolId}/providers/${wif.providerId}`,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    // An explicit auth client keeps its own scopes (the connector's defaults are not applied):
    // sqlservice.login for the IAM database login, cloud-platform for the SQL Admin API.
    scopes: [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/sqlservice.login"
    ],
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${wif.serviceAccountEmail}:generateAccessToken`,
    subject_token_supplier: {
      getSubjectToken: async () => currentVercelOidcToken()
    }
  };
}

function buildVercelAuthClient(wif: WorkloadIdentityConfig) {
  const client = ExternalAccountClient.fromJSON(buildExternalAccountJson(wif));
  if (!client) {
    throw new Error("Could not build the Workload Identity Federation auth client");
  }
  return client;
}

// The connector's client certificate (which also carries the IAM login) lives at most as long
// as the access token it was minted with, about an hour, and is renewed by a background timer.
// Fluid compute freezes the instance between requests, so that timer cannot be relied on: a
// request arriving after a freeze would get an expired certificate. Instead, the request path
// rebuilds the connector, with a freshly minted token, well before that expiry.
export const RENEW_BEFORE_EXPIRY_MS = 20 * 60_000;
// Past this point a failed rebuild is an error; before it, the current connector keeps serving.
const HARD_EXPIRY_MARGIN_MS = 2 * 60_000;
// Used when the expiry is unknown (Application Default Credentials, local development).
const ASSUMED_LIFETIME_MS = 55 * 60_000;
const REBUILD_TIMEOUT_MS = 15_000;
// Retired connectors are closed later only to stop their refresh timers; closing does not
// touch sockets already handed to pg, so in-flight queries are unaffected either way.
const RETIRED_CONNECTOR_CLOSE_DELAY_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;

export interface CloudSqlPool {
  readonly pool: Pool;
  /** Renew the connector if its credentials are getting old. Call before using the pool. */
  ensureFresh(nowMs?: number): Promise<void>;
  close(): Promise<void>;
}

interface ConnectorState {
  readonly connector: Connector;
  readonly stream: () => Duplex;
  readonly expiresAtMs: number;
}

function credentialExpiry(auth: AuthClient | undefined, loadedAtMs: number): number {
  const expiry = auth?.credentials?.expiry_date;
  return typeof expiry === "number" && expiry > loadedAtMs ? expiry : loadedAtMs + ASSUMED_LIFETIME_MS;
}

async function loadConnector(config: CloudSqlConfig): Promise<ConnectorState> {
  // A new auth client per load, so the token (and the certificate expiry the connector derives
  // from it) is minted now rather than reused from a cache that may be close to expiring.
  const auth = config.workloadIdentity ? buildVercelAuthClient(config.workloadIdentity) : undefined;
  const connector = new Connector(auth ? { auth } : {});
  // If this rejects, do not close() the connector: it keeps the rejected instance load and
  // close() would re-raise it as an unhandled rejection, which exits the process. Nothing was
  // scheduled, so there is nothing to clean up.
  const options = await connector.getOptions({
    instanceConnectionName: config.instanceConnectionName,
    ipType: IpAddressTypes.PUBLIC,
    authType: AuthTypes.IAM
  });
  const stream = options.stream as () => Duplex;

  try {
    // Open one connection now. It proves the certificate and IAM login work before the
    // connector is used, and it marks the instance as connected, so a later background
    // refresh failure is retried by the connector instead of thrown from a timer.
    const probe = new Client({
      stream,
      user: config.iamUser,
      database: config.database,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS
    });
    probe.on("error", (error) => console.error("[cloud-sql] probe client error", error));
    await probe.connect();
    try {
      await probe.query("SELECT 1");
    } finally {
      await probe.end();
    }
  } catch (error) {
    connector.close();
    throw error;
  }

  return { connector, stream, expiresAtMs: credentialExpiry(auth, Date.now()) };
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// Connects through the Cloud SQL connector (mutual TLS to the instance, no authorized
// network needed) and logs in as an IAM user with a short-lived OAuth token, so there is
// no database password anywhere.
export async function createCloudSqlPool(config: CloudSqlConfig): Promise<CloudSqlPool> {
  let current = await loadConnector(config);
  let rebuilding: Promise<void> | null = null;

  const pool = new Pool({
    // Indirection so new connections always use the current connector.
    stream: () => current.stream(),
    user: config.iamUser,
    database: config.database,
    max: config.poolMax,
    // Fail fast instead of hanging until the function timeout if a connection stalls.
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // Short idle timeout plus attachDatabasePool (below): Vercel keeps the instance alive
    // until idle clients are closed, so no sockets are left open across a Fluid suspension.
    idleTimeoutMillis: 5_000
  });
  attachDatabasePool(pool);
  // An idle client dying (instance frozen/resumed, server restart) emits 'error' on the pool.
  pool.on("error", (error) => {
    console.error("[cloud-sql] idle client error", error);
  });
  // pg removes the pool's idle listener while a client is checked out, and the Prisma adapter
  // adds none, so a connection reset mid-query or mid-transaction would otherwise be an
  // uncaught 'error' that kills the function. The failing query still rejects normally.
  pool.on("connect", (client) => {
    client.on("error", (error) => {
      console.error("[cloud-sql] client error", error);
    });
  });

  // Each rebuild attempt gets a generation number. An attempt that timed out is abandoned: the
  // next request starts a new one, and if the abandoned attempt finishes later, its connector is
  // closed instead of replacing a newer one.
  let generation = 0;
  const startRebuild = (): Promise<void> => {
    const attemptGeneration = ++generation;
    const attempt = loadConnector(config).then((next) => {
      if (attemptGeneration !== generation) {
        next.connector.close();
        return;
      }
      const retired = current;
      current = next;
      setTimeout(() => retired.connector.close(), RETIRED_CONNECTOR_CLOSE_DELAY_MS).unref();
    });
    const tracked: Promise<void> = attempt.finally(() => {
      if (rebuilding === tracked) {
        rebuilding = null;
      }
    });
    rebuilding = tracked;
    return tracked;
  };

  return {
    pool,
    ensureFresh: async (nowMs = Date.now()) => {
      if (nowMs < current.expiresAtMs - RENEW_BEFORE_EXPIRY_MS) {
        return;
      }
      // Concurrent requests share one rebuild.
      const attempt = rebuilding ?? startRebuild();
      try {
        await withTimeout(attempt, REBUILD_TIMEOUT_MS, "Cloud SQL connector rebuild timed out");
      } catch (error) {
        if (rebuilding === attempt) {
          // Abandon a stalled or failed attempt so the next request can start a fresh one.
          rebuilding = null;
          generation++;
        }
        if (nowMs < current.expiresAtMs - HARD_EXPIRY_MARGIN_MS) {
          // The current credentials are still good; serve with them and retry next request.
          console.warn("[cloud-sql] connector rebuild failed; keeping the current one", error);
          return;
        }
        throw error;
      }
    },
    close: async () => {
      await pool.end();
      current.connector.close();
    }
  };
}
