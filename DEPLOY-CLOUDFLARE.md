# Deploying the Sales CRM on Cloudflare

```
Browser ──► Cloudflare Worker "kensium-crm"   https://crm.<domain> (staff)   https://proposals.<domain> (buyers)
              │  static web app (apps/web/dist), SPA fallback; /p and /f on the buyer host → buyer.html
              │  /api /auth /public /healthz /readyz ──► Durable Object CrmApi ──► Container (repository Dockerfile)
              │                                                                    Node 26 API + headless Chromium (PDFs)
              │  cron every 5 min ──► /readyz (keeps the container and its job loop awake)  + in-process job loop
              ▼
            Cloudflare R2 bucket "kensium-crm-files" (proposal PDFs, signatures, reports)  ◄── S3 API
            Neon PostgreSQL (outside Cloudflare; Cloudflare has no hosted Postgres)        ◄── TCP 5432, TLS
```

Files: `deploy/cloudflare/wrangler.jsonc` (Worker, assets, container, routes, settings),
`deploy/cloudflare/src/worker.ts` (routing, container start, cron), `.github/workflows/deploy-cloudflare.yml` (the
deploy runs on GitHub because building the container image needs Docker), `Dockerfile` (`MIGRATE_ON_START=true` runs
the migrations when the container starts), `apps/server/src/platform/r2-storage.ts` (`STORAGE_DRIVER=r2`).

## Costs (estimate, November 2026 prices)

| Item | Plan | About |
|---|---|---|
| Workers Paid (required for Containers) | monthly | USD 5 |
| API container `standard-1` (1/2 vCPU, 4 GiB, 8 GB disk), always on | usage | USD 25-30 / month |
| R2 (files) | free tier 10 GB | USD 0 |
| Neon PostgreSQL | free tier (0.5 GB) or Launch | USD 0-19 |
| OpenAI (Copilot) | usage | about USD 0.00014 per question |

## What you do, once (about 45 minutes)

Never paste keys or passwords into a chat. Each one goes straight into the Cloudflare dashboard, a `wrangler secret put`
prompt in your own terminal, GitHub secrets, or the git-ignored file `.env.cloudflare.local`.

### 1. Cloudflare account
1. **Workers & Pages → Plans → Workers Paid** (USD 5/month). Containers need it.
2. Copy your **Account ID** (Workers & Pages overview, right side).
3. **R2 → Create bucket** `kensium-crm-files` (location: Automatic).
4. **R2 → Manage API tokens → Create API token**: permission *Object Read & Write*, bucket `kensium-crm-files`.
   Keep the **Access Key ID** and **Secret Access Key** (shown once).
5. **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"** template, then add *Account → Containers →
   Edit* and *Zone → Workers Routes → Edit* for your domain's zone. Keep the token (used by GitHub only).

### 2. Database (Neon)
1. Create a project at neon.tech, region **AWS US East (N. Virginia)** (or the region closest to your users).
2. Database name **`crm_demo_dev`** — the demo-data commands only run on a database whose name ends in `_dev`
   (safety rule). Use another name only if you will not load demo data.
3. **SQL editor** (as the owner role) — create the restricted app role (the migrations grant it access):
   ```sql
   CREATE ROLE crm_app LOGIN PASSWORD '<choose a strong password>';
   ```
4. Two connection strings (Dashboard → Connect, *Direct connection*, with `?sslmode=require`):
   - `DATABASE_URL_MIGRATOR` = the owner role (runs migrations, owns the tables)
   - `DATABASE_URL` = the same host and database, user `crm_app` and its password

### 3. Settings in the repository (no secrets)
In `deploy/cloudflare/wrangler.jsonc` replace `example.com` (4 places) with your domain and
`REPLACE-WITH-CLOUDFLARE-ACCOUNT-ID` with the Account ID. Commit and push to GitHub. (Or tell Claude the domain and
Account ID — neither is secret.)

### 4. GitHub secrets
Repository **Settings → Secrets and variables → Actions → New repository secret**:
`CLOUDFLARE_API_TOKEN` (step 1.5) and `CLOUDFLARE_ACCOUNT_ID`.

### 5. First deploy
GitHub → **Actions → Deploy to Cloudflare → Run workflow** (branch with the changes). It builds the web app, builds and
pushes the API image, and deploys the Worker with its two custom domains. The API answers 503 until step 6 is done.

### 6. Worker secrets (in your own terminal — PowerShell)
```powershell
cd C:\dev\BRDv2\deploy\cloudflare
npx wrangler login
```
Then run each line and paste the value when asked (nothing is shown or saved on disk):
```powershell
npx wrangler secret put DATABASE_URL
npx wrangler secret put DATABASE_URL_MIGRATOR
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put KEYRING_LOCAL_MASTER_KEY
npx wrangler secret put ESIGN_WEBHOOK_SECRET
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put AI_API_KEY
```
Generate the three random values with (prints a fresh value each time; copy it straight into the prompt):
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```
for `BETTER_AUTH_SECRET` (and again for `ESIGN_WEBHOOK_SECRET`), and
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
for `KEYRING_LOCAL_MASTER_KEY` (64 hex characters; never change it after go-live).

The next request (or the cron within 5 minutes) starts the container: it runs the migrations, then the API.
Check: `https://crm.<domain>/readyz` returns `{"status":"ready"}` (first start can take a minute or two).

### 7. Demo data (optional, from this PC)
Create `C:\dev\BRDv2\.env.cloudflare.local` (git-ignored) with the same values as the Worker secrets plus:
```
NODE_ENV=development
APP_ORIGIN=https://crm.<domain>
BUYER_ORIGIN=https://proposals.<domain>
STORAGE_DRIVER=r2
R2_ACCOUNT_ID=<account id>
R2_BUCKET=kensium-crm-files
AI_PROVIDER=fake
SEED_PASSWORD=<the demo users' password you want>
```
Then, in PowerShell from `C:\dev\BRDv2`:
```powershell
$env:CRM_ENV_FILE = ".env.cloudflare.local"
```
```powershell
pnpm db:seed
```
```powershell
pnpm db:seed:avengers
```
```powershell
Remove-Item Env:CRM_ENV_FILE
```
Sign in at `https://crm.<domain>` as Tony Stark (admin), Captain America (manager), Spider-Man or Black Widow with
`SEED_PASSWORD`. Without demo data, create the first admin instead: `pnpm --filter @crm/server bootstrap:admin` with
the same `CRM_ENV_FILE`.

## Everyday operations
- **Deploy a change**: push, then Actions → Deploy to Cloudflare. The Worker updates first; the container rolls over
  (a short gap while it restarts and migrates).
- **Logs**: `npx wrangler tail` in `deploy/cloudflare`, or Workers → kensium-crm → Logs. No secrets are logged.
- **Switch the AI to the simulator**: set `AI_PROVIDER` to `fake` in `wrangler.jsonc` vars and redeploy.
- **Change a secret**: `npx wrangler secret put <NAME>` (restarts the container on the next version).
- **Rollback**: Workers → kensium-crm → Deployments → roll back to a previous version.

## Limits to know
- One container instance (`max` 1 by design: the job loop must not run twice). Cold start after a sleep or redeploy:
  about 1-3 s for the container plus the API start; the 5-minute cron keeps it awake.
- The container disk is wiped on every restart: all files live in R2 (`STORAGE_DRIVER=r2`). Nothing may be stored
  under `STORAGE_DIR` in production.
- E-signature is the simulator and email is logged (`ALLOW_SIMULATED_PROVIDERS=true`): a demo deployment.
- Two hostnames are required: staff (`crm.`) and buyers (`proposals.`); internal pages are never served on the buyer
  host.
