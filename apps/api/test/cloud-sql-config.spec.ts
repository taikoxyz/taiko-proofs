import { loadCloudSqlConfig } from "../src/database/cloud-sql-config";
import { buildExternalAccountJson } from "../src/database/cloud-sql-pool";
import {
  rememberVercelOidcToken,
  resetVercelOidcTokenForTests
} from "../src/database/vercel-oidc-token";

const WIF_ENV = {
  GCP_PROJECT_NUMBER: "790288402401",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel-taikoproofs",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel",
  GCP_SERVICE_ACCOUNT_EMAIL: "taikoproofs-api@evmchain.iam.gserviceaccount.com"
};

describe("loadCloudSqlConfig", () => {
  it("returns null without CLOUD_SQL_INSTANCE, so DATABASE_URL is used", () => {
    expect(loadCloudSqlConfig({ CLOUD_SQL_INSTANCE: "" })).toBeNull();
    expect(loadCloudSqlConfig({})).toBeNull();
  });

  it("requires DB_IAM_USER with CLOUD_SQL_INSTANCE", () => {
    expect(() => loadCloudSqlConfig({ CLOUD_SQL_INSTANCE: "p:r:i" })).toThrow(/DB_IAM_USER/);
  });

  it("uses defaults and ADC when no Workload Identity vars are set", () => {
    expect(
      loadCloudSqlConfig({ CLOUD_SQL_INSTANCE: "p:r:i", DB_IAM_USER: "sa@p.iam" })
    ).toEqual({
      instanceConnectionName: "p:r:i",
      iamUser: "sa@p.iam",
      database: "taikoproofs",
      poolMax: 5,
      workloadIdentity: null
    });
  });

  it("parses a full Workload Identity config", () => {
    const config = loadCloudSqlConfig({
      CLOUD_SQL_INSTANCE: "evmchain:us-east4:taikoproofs-postgres",
      DB_IAM_USER: "taikoproofs-api@evmchain.iam",
      DB_NAME: "proofs",
      DB_POOL_MAX: "5",
      ...WIF_ENV
    });
    expect(config).toMatchObject({
      database: "proofs",
      poolMax: 5,
      workloadIdentity: {
        projectNumber: "790288402401",
        poolId: "vercel-taikoproofs",
        providerId: "vercel",
        serviceAccountEmail: "taikoproofs-api@evmchain.iam.gserviceaccount.com"
      }
    });
  });

  it("rejects a partial Workload Identity config", () => {
    expect(() =>
      loadCloudSqlConfig({
        CLOUD_SQL_INSTANCE: "p:r:i",
        DB_IAM_USER: "sa@p.iam",
        GCP_PROJECT_NUMBER: "1"
      })
    ).toThrow(/missing GCP_WORKLOAD_IDENTITY_POOL_ID, GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID/);
  });

  it("rejects a non-positive pool size", () => {
    expect(() =>
      loadCloudSqlConfig({ CLOUD_SQL_INSTANCE: "p:r:i", DB_IAM_USER: "u", DB_POOL_MAX: "0" })
    ).toThrow();
  });
});

describe("buildExternalAccountJson", () => {
  afterEach(() => resetVercelOidcTokenForTests());

  it("points STS at the pool provider and impersonates the service account", async () => {
    const json = buildExternalAccountJson({
      projectNumber: "790288402401",
      poolId: "vercel-taikoproofs",
      providerId: "vercel",
      serviceAccountEmail: "taikoproofs-api@evmchain.iam.gserviceaccount.com"
    });
    expect(json.audience).toBe(
      "//iam.googleapis.com/projects/790288402401/locations/global/workloadIdentityPools/vercel-taikoproofs/providers/vercel"
    );
    expect(json.service_account_impersonation_url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/taikoproofs-api@evmchain.iam.gserviceaccount.com:generateAccessToken"
    );

    expect(json.scopes).toContain("https://www.googleapis.com/auth/sqlservice.login");

    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = `${encode({})}.${encode({ exp: Math.floor(Date.now() / 1000) + 7200 })}.sig`;
    rememberVercelOidcToken(token);
    await expect(json.subject_token_supplier.getSubjectToken()).resolves.toBe(token);
  });
});
