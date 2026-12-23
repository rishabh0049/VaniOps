# Runbook

For whoever is on call. Each alert links here. Start with the dashboard "vaniops production overview" in Cloud Monitoring, then follow the section for the alert. Every request has an id; to follow one, search the logs for it (`jsonPayload.ctx.request_id="req-..."`). Error responses show the id to the person who hit them.

Commands assume `PROJECT`, `REGION` and `SERVICE` are set (`SERVICE` is `vaniops`).

## First five minutes

1. Is the service answering? `curl -s https://<service-url>/readyz` should print `{"status":"ok"}`. `/healthz` only says the process is alive.
2. Open the dashboard: sessions, time to first audio, errors, instances, CPU, memory.
3. Recent errors: `gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="vaniops" AND severity>=ERROR' --project $PROJECT --freshness=30m --limit=30`
4. Did something change? `gcloud run revisions list --service vaniops --region $REGION --project $PROJECT --limit 5`. A problem that began with a new revision is fixed by rolling back first and investigating after.

## Roll back

GitHub: Actions, Deploy, Run workflow, set `rollback_to` to a good revision name (the previous one is printed at the end of each release run). Or directly:

```
gcloud run services update-traffic vaniops --region $REGION --project $PROJECT --to-revisions <good-revision>=100
```

Sessions already open stay on their instance. Workers on the bad revision reconnect when it is drained, or at the end of their session.

## Not ready (alert: not ready)

`/readyz` is 503. The body says why: `starting` (not finished starting), `unavailable` (the database does not answer), `draining` (the instance is shutting down, normal for a minute during a deploy).

- `unavailable`: check the Firestore status page and the service account's `roles/datastore.user`. `gcloud firestore databases describe --database='(default)' --project $PROJECT`.
- Never becomes ready after a deploy: read the new revision's logs. The usual causes are a setting the production check refuses (the error names it, for example "ALLOWED_ORIGINS must list only https origins") or a missing secret version. Roll back.

## Server errors, errors in the logs

Find the cause from the log lines. Common ones:

- `[http] request failed` with a request id: the line carries the error's name and a redacted message; reproduce with the id.
- `[process] uncaughtException`: the instance exited and was replaced. Look for the cause in the `message` field.
- `[voice.input] failure` / `[voice.output] failure`: a session broke. Check for a pattern in `asset_id` or in a recent deploy.

If errors started with a release, roll back.

## Voice model down (alert: voice model connection failing)

Workers are seeing "the voice assistant could not connect" or "is unavailable right now". The service is protecting itself: it retries once, then opens a circuit breaker for 30 seconds at a time.

1. Check Gemini status and your quota in the console (Vertex AI quotas for Live sessions, or the Gemini API key's limits).
2. Look at the cause: `jsonPayload.message="[live.connect] failed"` lines carry the error name and a redacted message.
   - Permission or credential errors after a change: check the runtime service account has `roles/aiplatform.user`, or that the `*-google-api-key` secret has a current version.
   - Quota or rate errors: raise the quota, or lower `max_sessions_per_instance` and `max_instances`.
3. Nothing to do on our side if it is a Google outage. The breaker closes by itself after one successful connection. Tell supervisors that workers should use the normal paper process meanwhile.

## Slow answers (alert: slow answers)

The 95th percentile time from the worker finishing a sentence to the first audio is over the threshold (2.5 s by default; the target is about 1.5 s).

1. Is it the model or us? The dashboard's gateway-overhead figure (`vaniops_turn_overhead_seconds`) should be a few milliseconds. If it is high, the instance is overloaded: check CPU and the event-loop delay in `/metrics`.
2. Overloaded: lower `max_sessions_per_instance` (more instances, fewer sessions each), or raise CPU. See [capacity](CAPACITY.md).
3. Not overloaded: model latency. Check region (`gemini_location`) and Google's status.

## Running out of room (alert: instances at maximum, CPU or memory high)

- Instances at maximum and sessions being refused with "too many people": raise `max_instances` (Terraform). The ceiling on global sessions is `max_instances x max_sessions_per_instance`.
- CPU high with few sessions: look at the load test results in [capacity](CAPACITY.md) and lower `max_sessions_per_instance`.
- Memory high and rising: capture `/metrics`, restart the instance by deploying the same image, and open an issue with the memory trend. A healthy instance's memory is flat once warm.

## Daily budget reached (alert: budget refusing sessions)

New sessions are refused until midnight UTC. Check real usage first: `GET /api/usage/today` (supervisor). If the spend is legitimate and the cap is too low, raise `daily_max_spend_usd` in Terraform and apply. Do not raise it to silence an alert before checking for abuse (a spike of sessions from one user in the logs).

## Kill switch

Refuses all new sessions and reconnects at once; connections already open continue until they end. As an administrator:

```
curl -X POST https://<service-url>/api/admin/kill -H "Authorization: Bearer <admin token>" -H "Content-Type: application/json" -d '{"on": true}'
```

It affects the instance that answers the call and lasts until that instance restarts. For a durable stop on every instance, set `KILL_SWITCH=true` in the deployment (Terraform variable or `gcloud run services update ... --update-env-vars KILL_SWITCH=true`). Every change is logged with the administrator's id and raises an alert.

## Accounts

- Add or change a person: `npm run set-role -- --project $PROJECT --email <email> --role <worker|supervisor|admin> --create --name "<name>" --api-key <web api key>`.
- Remove access now: `--role none`, then disable the account in Authentication (the role change reaches an already signed-in person within an hour; a disabled account cannot renew its token).
- Someone sees "no access yet": they have an account but no role. Set one.
- Lost admin access: another admin runs the command above. If there is none, a project owner can run it with their own gcloud login.

## Secrets

Secret values are never in Terraform or in the repository. Add a new version, then deploy any new revision to pick it up (the service reads `latest` at start):

```
printf '%s' '<new value>' | gcloud secrets versions add vaniops-shared-token --data-file=- --project $PROJECT
```

Rotate the shared token (if enabled) and any API key after anyone who knew them leaves, and whenever one may have been exposed. Disable the old version afterwards.

## Restore data

Firestore keeps seven days of point-in-time recovery and a daily backup.

- Restore to a new database (never over the live one) from a point in time:
  `gcloud firestore databases clone --source-database='projects/'$PROJECT'/databases/(default)' --snapshot-time=<RFC3339 time> --destination-database=restored-<date> --project $PROJECT`
- Or from a daily backup: `gcloud firestore backups list --project $PROJECT`, then `gcloud firestore databases restore --source-backup=<backup> --destination-database=restored-<date> --project $PROJECT`.
- Check the restored data, then either copy what you need back or point the service at it by setting `FIRESTORE_DATABASE`.

These commands depend on the installed gcloud version; run each with `--help` first, and practise a restore once in staging before you need one.

## After an incident

Write down: when it started and ended, how it was noticed, the request ids involved, the cause, what fixed it, and the one change that would have prevented or shortened it. Add an alert or a test for it.
