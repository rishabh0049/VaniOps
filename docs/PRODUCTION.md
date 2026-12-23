# Running VaniOps in production

This is the guide for operating the service on Google Cloud: how it is built, who can use it, how it is deployed, and what protects it. For day-to-day problems see the [runbook](RUNBOOK.md). For how many sessions an instance holds, see [capacity](CAPACITY.md).

## What this is, and is not

VaniOps is a voice gateway between a worker's browser and Gemini Live, with a server-held safety gate in front of every work order. It is operated like a production service: signed-in users with roles, shared limits, health checks, metrics, alerts, backups, gradual rollouts and a rollback.

It is not connected to a real maintenance system. Stock, permits and work orders live in its own Firestore database, and the bundled records are fictional. Using it in a plant needs an integration with that plant's work-order and permit systems, and the plant's own isolation process stays in charge of safety. See [limitations](LIMITATIONS.md).

## Shape of the deployment

```
Browser ──HTTPS / WSS──▶ Cloud Run (1 to N instances, one Node process each)
                           │  sign-in token checked here, roles enforced here
                           ├──▶ Firestore   sessions, orders, permits, audit events, limits (shared by all instances)
                           ├──▶ Gemini Live voice and tools (Vertex with the service account, or an API key in Secret Manager)
                           └──▶ Cloud Logging → log-based metrics → Cloud Monitoring alerts and dashboard
```

- **Instances are interchangeable.** Anything that must be shared lives in Firestore: stock, orders and their idempotency keys, permits, the audit trail, the daily budget, and the per-user hourly limit. An instance holds only the live sockets it serves.
- **Scaling.** Cloud Run adds instances as sessions arrive. Each instance accepts at most `max_sessions_per_instance` voice sessions (default 40), so the whole service can never exceed `max_instances x max_sessions_per_instance` at once. Measured numbers and how to size this are in [capacity](CAPACITY.md).
- **Restarts and deploys.** On shutdown an instance tells each client to reconnect (close code 1001). The browser reconnects and resumes its session on another instance. A new revision gets traffic gradually, see below. The free single-instance setup is described in [deploying for free](DEPLOY.md).

## Who can use it

Two ways in, both checked on the server for every HTTP call and every voice session:

| | Firebase sign-in (recommended) | Shared token |
|---|---|---|
| Who | Named people with an account an administrator created | Anyone holding the token |
| Identity in the audit trail | The person's id and name | "shared-token" |
| Role | From the account's `role` claim | Administrator |
| Turn on | `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY` | `SHARED_TOKEN` |

Turn the shared token off in a real deployment (leave `enable_shared_token` false). A production service refuses to start with neither enabled.

**Roles**

| Role | Can do |
|---|---|
| `worker` | Open voice sessions |
| `supervisor` | Everything a worker can, plus read sessions, orders, spares, flags and usage; issue and revoke permits; acknowledge flags |
| `admin` | Everything a supervisor can, plus the kill switch, demo reset and the metrics endpoint |

An account with no role, or an unknown role, is refused (403). Nobody can register themselves: self sign-up is switched off.

**Two safety rules that follow from identity**

- A permit is recorded under the supervisor's own signed-in name. The name typed in the form is used only with the shared token.
- **Two-person rule.** A supervisor cannot issue the permit for a session they opened themselves (403, `SELF_APPROVAL`). Permits are for per-session approval; plant-wide permits are not covered by this check.

**Managing people.** With the `roles/firebaseauth.admin` role and `gcloud` signed in:

```
npm run build
npm run set-role -- --project <project> --email asha@plant.example --role supervisor --create --name "Asha Rao" --api-key <web api key>
npm run set-role -- --project <project> --email ravi@plant.example --role none     # remove access
```

`--create` makes the account with a random password nobody sees and, with `--api-key`, emails the person a link to choose their own. A changed role applies at the person's next token renewal, within an hour, or when they sign in again. A removed role has the same delay, so for an urgent removal also disable the account in the Authentication page of the console.

**How tokens are checked.** The service verifies the Firebase ID token's signature against Google's published keys, the issuer and audience (your project), the expiry, and that the algorithm is RS256. A Firebase token is accepted only from the `Authorization` header or the voice socket's first message, never from a URL.

## Limits that protect the budget

| Limit | Scope | Setting |
|---|---|---|
| Daily spend and audio minutes | All instances (Firestore) | `DAILY_MAX_SPEND_USD`, `DAILY_MAX_AUDIO_MINUTES`, both required in production |
| Sessions per user per hour | All instances (Firestore); per signed-in user, or per client address with the shared token | `MAX_SESSIONS_PER_IP_PER_HOUR` |
| Concurrent sessions | One instance | `MAX_CONCURRENT_SESSIONS`; global ceiling is this times `max_instances` |
| Sessions per hour in total | One instance | `MAX_SESSIONS_PER_HOUR` |
| Session length | Each session | `MAX_SESSION_SECONDS` |
| Kill switch | All new sessions | Admin API; or `KILL_SWITCH=true` and redeploy |

The daily caps are checked when a session starts and after each model response, so a session in progress can run a little past the cap before it is ended. The overshoot is bounded by the concurrent-session ceiling times one session's cost. If the shared counters cannot be read, new sessions are refused rather than let through.

Warming the model connection when a page loads checks the limits but counts nothing, so reloading a page does not use anyone's allowance. Warming is itself bounded: on each instance at most two warm connections per person at a time, and three warm-ups per socket.

**Sockets.** Each instance accepts at most `MAX_CONNECTIONS` voice sockets (default: `MAX_CONCURRENT_SESSIONS + 20`, the Cloud Run concurrency Terraform sets), so idle sockets cannot use up the room real sessions need. A socket that has not signed in within `WS_AUTH_TIMEOUT_MS` (10 s) is closed, and one that signed in but never started a session is closed after `WS_IDLE_TIMEOUT_S` (10 minutes).

**Resuming.** Only the person who opened a session can resume it, and a resumed session keeps its original owner, so the two-person rule cannot be dodged by resuming someone else's session.

Behind Cloud Run, set `TRUSTED_PROXY_HOPS=1` (Terraform does) so limits follow the real client address from `X-Forwarded-For`. Only the entry the platform's own proxy added is trusted; anything a client puts earlier in the header is ignored.

## What happens when something fails

- **Voice model unreachable.** A connection attempt is retried once with a short random delay. After repeated failures a circuit breaker opens for 30 seconds: new sessions are refused immediately with a clear message ("the voice assistant is unavailable, try again in a minute, or call your supervisor") and the model is not contacted. After the cooldown, attempts resume and one success closes the breaker.
- **Firestore slow or down.** Reads have timeouts. New sessions are refused if the limits cannot be checked. `/readyz` turns to 503 so the platform and the uptime check notice. Writes that must not be lost (orders) are transactions; best-effort audit events are queued and counted (`vaniops_audit_dropped`) if the queue overflows.
- **A crash.** The process logs the cause and exits; Cloud Run starts a new instance. Sessions on it resume elsewhere.

## Observability

- **Logs.** One JSON line per event with Cloud Logging's `severity`, `message` and `time`, and a request id on every request. The id is returned in the `X-Request-Id` header and in error bodies, so a worker's problem can be found by id. Access logs redact the `token` query value. Tokens, API keys and passwords are never logged.
- **Metrics.** `GET /metrics?format=prometheus` (admin only) in the Prometheus text format: requests and durations by route, active sessions, turn time to first audio, gateway overhead, live-connect results, breaker state, admission refusals, auth failures, audit queue, event-loop delay and memory. Cloud Run does not scrape this by itself. The alerts and the dashboard use log-based metrics that Terraform builds from the structured logs (sessions started, time to first audio, model connection failures, errors, refused sessions), plus Cloud Run's own request, instance, CPU and memory metrics.
- **Alerts** (to `alert_email`): not ready, server errors, errors in the logs, voice model failing or breaker open, slow answers (p95 time to first audio), instance count at maximum, CPU or memory high, daily budget reached, kill switch changed, monthly budget thresholds.

## Deploying

Infrastructure is Terraform in [`infra/terraform`](../infra/terraform/README.md). Application releases are a GitHub Actions workflow that holds no long-lived keys:

1. CI must pass (unit tests with the coverage gate, performance budgets, Firestore contract, browser tests).
2. The image is built and pushed to Artifact Registry, tagged with the commit.
3. A new revision is deployed **with no traffic** and checked at its own URL: ready, healthy, security headers present, API refuses an unauthenticated call.
4. It receives 10% of new sessions for five minutes. If it logs more than five errors, traffic goes back to the previous revision and the run fails.
5. Otherwise it receives everything.

A person approves the run (the `production` environment). To roll back, run the workflow with `rollback_to=<revision>`. Open sessions are not cut off by a traffic change. The Terraform code and the workflow have not yet been run against a real project. See the [bootstrap steps](../infra/terraform/README.md).

## Data

- **Backups.** Firestore point-in-time recovery (seven days) and a daily backup kept for seven days.
- **Retention.** Audit events, sessions and challenges expire 30 days after their last activity (a heartbeat or an update pushes it forward) and rate-limit counters after two hours; Firestore TTL policies remove them. Work orders, reservations, permits and flags are business records and are kept.
- **Deletion protection** is on for the database and the service in production.

## Known gaps

- No integration with a real maintenance system, and no real plant has used it. See [limitations](LIMITATIONS.md).
- A role change or removal takes effect at the next token renewal (up to an hour).
- Capacity with the live model has not been measured. The numbers in [capacity](CAPACITY.md) are for the gateway with a scripted model; set `max_sessions_per_instance` conservatively until you have run the load test against the live model.
- Sign-in is email and password. There is no multi-factor step, single sign-on or password policy beyond the provider's defaults.
- Daily caps can be exceeded slightly, as described above.
- The supervisor screens poll. Each poll reads recent sessions and up to 100 flags, so database reads grow with the number of open screens; `POLL_INTERVAL_MS` sets the pace.
- A session that fails to start after its limits were checked (for example because the database went down at that moment) still counts toward that person's hourly allowance.
- A resumed session is the same session, so it is not counted against the limits again.
- Sockets that never sign in are closed after ten seconds and capped per instance, but a hostile client can still keep an instance's socket cap full by reconnecting. Put Cloud Armor or another edge rate limit in front if the service is exposed to the open internet.
- Failed sign-ins are throttled per client address and per instance (`MAX_AUTH_FAILURES_PER_MINUTE`, default 30), not across instances. Production also requires a shared token of at least 24 characters; use sign-in for anything real.
- The signed-in token is kept in the browser tab's session storage, so a script injected into a page could read it. The pages set a content security policy without inline script to make that hard, but there is no separate check against it.
- Cloud Run gives a service two addresses (the deterministic one used by default and a generated one). Browsers opening any other address, including a custom domain, are refused by the origin check until it is added to `allowed_origins`.
