# Infrastructure

Terraform for one environment of VaniOps on Google Cloud: Cloud Run, Firestore (with point-in-time recovery, a daily backup and expiry policies), a least-privilege runtime service account, Secret Manager, Artifact Registry, Identity Platform sign-in, log-based metrics, alerts, an uptime check, a dashboard, an optional budget, and optional keyless deploys from GitHub Actions.

**Applying this costs money.** It needs a billing account, and it turns on things with no free allowance, or only a partial one: Vertex AI calls, point-in-time recovery, backups and always-allocated CPU. For a deployment that cannot bill you, use [deploying for free](../../docs/DEPLOY.md) instead.

Use one project per environment and one state prefix per environment. Read [the production guide](../../docs/PRODUCTION.md) first.

**Status.** CI runs `terraform fmt -check` and `terraform validate` on every change. These files have not yet been applied to a real project, so apply to staging first.

## One-time setup per environment

You need the Google Cloud CLI and Terraform 1.6 or newer, and an account with permission to create these resources (project owner is simplest for the first run).

1. **A project with billing** for the environment, and a bucket for Terraform state (versioned, private):
   ```
   gcloud storage buckets create gs://<state-bucket> --project <project> --location us-central1 --uniform-bucket-level-access
   gcloud storage buckets update gs://<state-bucket> --versioning
   ```
2. **Variables.** `cp environments/staging.tfvars.example environments/staging.tfvars` and fill it in. These files are git-ignored. None of the values is a secret.
3. **Initialise** with the bucket and a prefix for this environment:
   ```
   terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=vaniops/staging"
   ```
   Commit the generated `.terraform.lock.hcl` the first time.
4. **Secrets first**, only with `gemini_auth = "api_key"` or `enable_shared_token = true` (otherwise skip to 5). The service cannot be created while a secret it reads has no value. Create the empty secrets, then add each value; values never enter Terraform:
   ```
   terraform apply -var-file=environments/staging.tfvars -target=google_secret_manager_secret.app
   printf '%s' '<value>' | gcloud secrets versions add <secret-name> --data-file=- --project <project>
   ```
   The names are `vaniops-google-api-key` and `vaniops-shared-token`.
5. **First apply, in bootstrap mode.** The placeholder image cannot answer the readiness probe, so the probes are left off for this one apply:
   ```
   terraform apply -var-file=environments/staging.tfvars -var bootstrap=true
   ```
6. **Sign-in key.** In the console, APIs and Services, Credentials: create a browser API key, restrict it to the Identity Toolkit API and the Token Service API (which renews sign-ins) and to the service URL (`terraform output service_url`), and put it in `firebase_web_api_key`. (Identity Platform may ask you to enable it once in the console.)
7. **Connect the pipeline.** Set `github_repository` to `owner/name` and apply again. Then set these GitHub repository variables: `GCP_PROJECT_ID`, `GCP_REGION`, `CLOUD_RUN_SERVICE` (`vaniops`), and, from the outputs, `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOYER_SERVICE_ACCOUNT`. Create a GitHub environment named `production` that requires a reviewer.
8. **First release.** Run the Deploy workflow (or push to `main`). It deploys the real image.
9. **Turn the probes on.** Apply again without bootstrap mode. The image is not touched; only the probes are added:
   ```
   terraform apply -var-file=environments/staging.tfvars
   ```
10. **Create the first administrator** (see the production guide, "Managing people"), then sign in at `<service_url>/login`.

For production repeat with `production.tfvars` and the prefix `vaniops/production`, in a separate project.

The first apply also creates a composite Firestore index (for the abandoned-session query). Index builds take a few minutes; until it is ready the background sweep logs a warning and skips, and nothing else is affected.

## Day to day

- Change settings: edit the tfvars, `terraform plan`, review, `terraform apply`. A change to environment variables makes a new revision with the same image.
- Application releases do not go through Terraform. The pipeline deploys images and moves traffic; Terraform ignores those fields, so applying never undoes a release.
- `deletion_protection` is on by default for the service and the database. Turn it off in a throwaway staging project only.

## What gets created

| Area | Resources |
|---|---|
| Service | Cloud Run service, runtime service account, public invoker binding (optional) |
| Data | Firestore database with PITR, daily backup schedule, TTL policies on `events`, `sessions`, `challenges` and `ratelimits` |
| Secrets | Secret Manager secrets for the API key and shared token if enabled; access only for the runtime account |
| Images | Artifact Registry repository with a cleanup policy |
| Sign-in | Identity Platform email and password, self sign-up off |
| Deploys | Workload identity pool and provider limited to one repository and its `main` branch; a deployer account that can manage Cloud Run services, read logs, push images and run as the runtime account |
| Operations | Notification channel, uptime check, alert policies, log-based metrics, dashboard, optional billing budget |
