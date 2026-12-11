import { z } from "zod";

const emptyToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const optionalString = () => z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const CloudSqlEnvSchema = z.object({
  // e.g. evmchain:us-east4:taikoproofs-postgres. Unset = connect with DATABASE_URL as before.
  CLOUD_SQL_INSTANCE: optionalString(),
  // Postgres IAM user: the service account email without ".gserviceaccount.com".
  DB_IAM_USER: optionalString(),
  DB_NAME: z.preprocess(emptyToUndefined, z.string().trim().min(1).default("taikoproofs")),
  DB_POOL_MAX: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(5)),
  // Workload Identity Federation (Vercel OIDC). All unset = Application Default Credentials,
  // which is what a local `gcloud auth application-default login` provides.
  GCP_PROJECT_NUMBER: optionalString(),
  GCP_WORKLOAD_IDENTITY_POOL_ID: optionalString(),
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: optionalString(),
  GCP_SERVICE_ACCOUNT_EMAIL: optionalString()
});

export interface WorkloadIdentityConfig {
  readonly projectNumber: string;
  readonly poolId: string;
  readonly providerId: string;
  readonly serviceAccountEmail: string;
}

export interface CloudSqlConfig {
  readonly instanceConnectionName: string;
  readonly iamUser: string;
  readonly database: string;
  readonly poolMax: number;
  readonly workloadIdentity: WorkloadIdentityConfig | null;
}

const WIF_KEYS = [
  "GCP_PROJECT_NUMBER",
  "GCP_WORKLOAD_IDENTITY_POOL_ID",
  "GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID",
  "GCP_SERVICE_ACCOUNT_EMAIL"
] as const;

export function loadCloudSqlConfig(env: NodeJS.ProcessEnv = process.env): CloudSqlConfig | null {
  const parsed = CloudSqlEnvSchema.parse(env);
  if (!parsed.CLOUD_SQL_INSTANCE) {
    return null;
  }
  if (!parsed.DB_IAM_USER) {
    throw new Error("DB_IAM_USER is required when CLOUD_SQL_INSTANCE is set");
  }

  const setWifKeys = WIF_KEYS.filter((key) => parsed[key]);
  if (setWifKeys.length > 0 && setWifKeys.length < WIF_KEYS.length) {
    const missing = WIF_KEYS.filter((key) => !parsed[key]);
    throw new Error(`Workload Identity config is incomplete; missing ${missing.join(", ")}`);
  }

  return {
    instanceConnectionName: parsed.CLOUD_SQL_INSTANCE,
    iamUser: parsed.DB_IAM_USER,
    database: parsed.DB_NAME,
    poolMax: parsed.DB_POOL_MAX,
    workloadIdentity:
      setWifKeys.length === WIF_KEYS.length
        ? {
            projectNumber: parsed.GCP_PROJECT_NUMBER as string,
            poolId: parsed.GCP_WORKLOAD_IDENTITY_POOL_ID as string,
            providerId: parsed.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID as string,
            serviceAccountEmail: parsed.GCP_SERVICE_ACCOUNT_EMAIL as string
          }
        : null
  };
}
