# TaikoProofs Runbook

## Local setup
1. Copy envs:
   - `apps/api/.env.example` -> `apps/api/.env`
   - `apps/web/.env.example` -> `apps/web/.env`
2. (Optional) Start Postgres via Docker:
   - `cp .env.example .env`
   - `docker compose up -d`
   - Default port is `5433`, update `DATABASE_URL` if you change it.
3. Ensure Postgres is running and `DATABASE_URL` is correct.
4. Install deps: `pnpm install` from `taikoproofs/`.
5. Run migrations: `pnpm --filter @taikoproofs/api exec prisma migrate deploy`.
6. Start dev servers:
   - API: `pnpm --filter @taikoproofs/api dev`
   - Web: `pnpm --filter @taikoproofs/web dev`
7. Local defaults:
   - API listens on `http://localhost:3002`
   - Web uses `NEXT_PUBLIC_API_BASE_URL=http://localhost:3002`
   - If port `3000` is already occupied, Next may move the web app to another port, but it should still point at the API on `3002`.

## Indexing
- One-off indexer run: `pnpm --filter @taikoproofs/api indexer`
- Vercel cron will call `GET /admin/index` every 10 minutes.
- `/admin/index` requires `Authorization: Bearer <CRON_SECRET>`. Set `CRON_SECRET` on the API Vercel project (Vercel Cron sends it automatically). Without it the endpoint rejects every request, so indexing stops.
- Live indexing is Shasta-only from the fork at `2026-04-02 13:15:00 UTC`.
- If `SHASTA_START_BLOCK` is unset, a fresh database derives the first block at or after `2026-04-02 13:15:00 UTC` automatically.
- Pacaya data is archived in the existing `batches` / `batch_proofs` tables for display and history only.
- Do not point the indexer back at the Pacaya inbox and do not plan fresh Pacaya re-indexes. If historical Pacaya data is ever needed in a new environment, restore it from a database snapshot instead of chain re-indexing.
- Shasta proposals start at proposal id `1`; the activation-time `Proposed(id=0)` event is intentionally ignored.

## Vercel setup
- Two projects with explicit roots:
  - Web root: `apps/web`
  - API root: `apps/api` (keeps `vercel.json` + `api/` at project root)
- Web build command: `pnpm --filter @taikoproofs/web build`
- API build command: `pnpm --filter @taikoproofs/shared build && pnpm --filter @taikoproofs/api build`
- Run Prisma migrations outside Vercel builds (e.g. `db-migrate` workflow or `pnpm --filter @taikoproofs/api exec prisma migrate deploy`).
- Production domains:
  - Web: `proofs.taiko.xyz`
  - API: `api.proofs.taiko.xyz`
- DNS (GoDaddy / non-Vercel nameservers):
  - Set `A proofs.taiko.xyz 76.76.21.21`
  - Set `A api.proofs.taiko.xyz 76.76.21.21`
- Note: We have SSO protection enabled for `*.vercel.app`, so custom domains are the intended public entrypoints.

### GitHub Actions deploy (optional)
- Preview + production deploy workflows:
  - `.github/workflows/vercel--preview.yml`
  - `.github/workflows/vercel--production.yml`
  - Uses `.github/workflows/repo--vercel-deploy.yml` (Vercel CLI `build` + `deploy --prebuilt`).
- Required GitHub repo secrets:
  - `VERCEL_TOKEN`
  - `VERCEL_ORG_ID`
  - `VERCEL_PROJECT_ID_TAIKOPROOFS`
  - `VERCEL_PROJECT_ID_TAIKOPROOFS_API`
- Prisma migrations (`.github/workflows/db-migrate.yml`) need no database secret: the job authenticates to
  GCP with Workload Identity Federation as `taikoproofs-migrate@evmchain.iam.gserviceaccount.com` and runs
  `prisma migrate deploy` through the Cloud SQL Auth Proxy with IAM login (`--auto-iam-authn`). The
  identity only accepts this workflow on `main`.

### Database access (Cloud SQL `evmchain:us-east4:taikoproofs-postgres`)
- The API connects through the Cloud SQL Node.js connector and logs in as an IAM database user; there is no
  database password. Vercel OIDC (team issuer) is exchanged for a GCP service account via Workload Identity
  Federation (pool `vercel-taikoproofs`, provider `vercel`). Identities and grants live in
  `taiko-infra-mono` (`terraform/evmchain/iam`, `terraform/evmchain/data`).
- Vercel env for `taikoproofs-api`:

  | Variable | Production | Preview |
  |---|---|---|
  | `CLOUD_SQL_INSTANCE` | `evmchain:us-east4:taikoproofs-postgres` | same |
  | `DB_IAM_USER` | `taikoproofs-api@evmchain.iam` | `taikoproofs-api-preview@evmchain.iam` (read-only) |
  | `GCP_PROJECT_NUMBER` | `790288402401` | same |
  | `GCP_WORKLOAD_IDENTITY_POOL_ID` | `vercel-taikoproofs` | same |
  | `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | `vercel` | same |
  | `GCP_SERVICE_ACCOUNT_EMAIL` | `taikoproofs-api@evmchain.iam.gserviceaccount.com` | `taikoproofs-api-preview@evmchain.iam.gserviceaccount.com` |
  | `DATABASE_URL`, `DIRECT_URL` | unused while `CLOUD_SQL_INSTANCE` is set; keep the real value until the cutover is finished (see below) | same |

- Prisma 5 still requires `DATABASE_URL` to be set, but ignores it for queries when `CLOUD_SQL_INSTANCE` is set.
  Keep the real (password) value, for the interim role `taikoproofs_app`, in Vercel until the cutover is
  finished: then rollback is just unsetting `CLOUD_SQL_INSTANCE` and redeploying, and a deploy of older code
  (e.g. another PR merging first) still works.
- Finishing the cutover, in this order: confirm only IAM users log in (Cloud SQL `connection authorized` logs),
  `ALTER ROLE taikoproofs_app NOLOGIN` (`taikoproofs` itself is already `NOLOGIN`), close the network
  (Terraform), then replace `DATABASE_URL`/`DIRECT_URL` with a password-free placeholder such as
  `postgresql://iam@localhost/taikoproofs` and delete the GitHub environment secrets of the same name. After
  this, rolling back means re-enabling the role, setting a new password and restoring the network first.
- Manual access: `cloud-sql-proxy --auto-iam-authn evmchain:us-east4:taikoproofs-postgres` with your own IAM
  user, or `gcloud sql connect`.

## Proof classification
- Live Shasta proof classification does not rely on a local verifier mapping file.
- The indexer decodes `prove(bytes,bytes)` calldata, reads the inbox `proofVerifier` from `getConfig()`, and classifies verifier ids directly from the Shasta proof payload.

## Troubleshooting
- If Shasta proposals show empty proof systems, verify RPC health and confirm the proof tx input decodes as `prove(bytes,bytes)`.
- If latency metrics are empty, ensure `proposed_at` and `proven_at` are populated in either `batches` or `shasta_proposals`.
