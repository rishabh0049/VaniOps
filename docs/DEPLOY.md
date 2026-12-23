# Deploying for free

Terms below were read from each provider's own pages on 2026-12-23. Free tiers change, so check them again before relying on one.

## Options

| Option | Card needed | Can it ever bill you | Catch | Use it for |
|---|---|---|---|---|
| Your laptop, fake model (`LIVE_BACKEND=fake make run`) | No | No | Scripted conversation, nothing online | Showing the flow with no accounts at all |
| **Render free + Firebase Spark + Gemini free tier** | No | No: services are suspended, not billed | Sleeps after 15 idle minutes, about 1 minute to wake; 0.1 CPU, 512 MB | **The online demo (recommended)** |
| Laptop + Cloudflare quick tunnel | No | No | Temporary URL, testing only, your machine must stay on | A live share during a call |
| Railway Free | No | No: stops when the monthly $5 of usage is spent | Sleeps after 5 to 10 quiet minutes; key file setup not wired up here | A faster instance, with extra work |
| Google Cloud Run free tier (Terraform in `infra/terraform`) | Yes | Yes: no hard spend cap | Needs a billing account | The production design you can explain |

Not free enough: Fly.io (bills your card once the monthly $5 is used), Hugging Face Docker Spaces (need the paid PRO plan), Koyeb (requires a card). Oracle's page could not be read.

Why Render: it needs no card, its free instance does not run out of credit, and it builds the `Dockerfile` as it is. The price is a cold start, so open the page a minute before you demo it.

## Public demo (one click)

Running at <https://vaniops-demo.onrender.com/demo>. **It is scripted, not AI**: no API key is configured, on purpose, so the public server has no secret to leak and no quota or bill to abuse. To use real Gemini, clone the repository and follow [use your own key](../README.md#use-real-ai-with-your-own-key).

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/rishabh0049/VaniOps)

Sign in to Render with GitHub and approve the Blueprint. `render.yaml` needs no values: it runs the scripted assistant with in-memory data, with no sign-in, so there are no keys to leak and nothing to bill. Visitors can run the whole flow and issue the mock permit for their own session. They cannot use admin controls or list other people's sessions.

## Private deployment with real voice (Render, Firebase and Gemini)

Do not attach a billing account to the Google project and do not add a card to Render. That is what keeps the total at zero.

1. **Firebase project** (console.firebase.google.com), on the Spark plan.
   - Firestore Database → Create database → production mode → location `asia-southeast1` (next to Render's Singapore region).
   - Authentication → Sign-in method → enable Email/Password. An account without a role gets nothing from this service (403).
   - Project settings → note the project id and the Web API key.
2. **Database rules and index**, from the repository root:
   ```bash
   npx firebase-tools@14.27.0 login
   npx firebase-tools@14.27.0 deploy --only firestore --project <project-id>
   ```
   The rules deny all direct client access. Without them a database left in test mode is open to anyone holding the web API key.
3. **Server key.** In console.cloud.google.com, same project: IAM → Service accounts → create `vaniops-server` with the single role *Cloud Datastore User* → Keys → add a JSON key. Keep the file outside the repository.
4. **Gemini API key** at aistudio.google.com, in a project with no billing. The free tier lets Google use what you send to improve its products, so use only the fictional data in this repository. Check your rate limits for the live model there; they are not published.
5. **Seed the spare parts** once:
   ```bash
   npm ci && npm run build
   GOOGLE_APPLICATION_CREDENTIALS=<path-to-key.json> GOOGLE_CLOUD_PROJECT=<project-id> \
     SEED_ALLOWED_PROJECTS=<project-id> REPO_BACKEND=firestore npm run seed
   ```
6. **Render** (dashboard.render.com): New → Blueprint → pick this repository and set the Blueprint path to `deploy/render-live.yaml`. It sets everything; type the values it asks for. `ALLOWED_ORIGINS` is the service URL, for example `https://vaniops.onrender.com`, with no trailing slash.
7. **Secret file:** the service → Environment → Secret Files → add `gcp-key.json` with the key's contents, then redeploy.
8. **Check it:**
   ```bash
   curl https://<service>.onrender.com/readyz
   curl -H "Authorization: Bearer <SHARED_TOKEN>" https://<service>.onrender.com/api/whoami
   curl -H "Authorization: Bearer <SHARED_TOKEN>" -H "X-Forwarded-For: 192.0.2.1" -H "CF-Connecting-IP: 192.0.2.1" https://<service>.onrender.com/api/whoami
   ```
   `client_ip` must be your own public address in both answers, never `192.0.2.1`. If it is not, the rate limits are counting the wrong thing. On Render the address comes from `CLIENT_IP_HEADER=cf-connecting-ip`, which its Cloudflare edge sets; counting proxy hops does not work there. Render does not document its proxy chain, and the rate limits depend on this value.
9. **Open** `https://<service>.onrender.com/demo#token=<SHARED_TOKEN>`.

**Treat that link as a password.** The shared token is an administrator. Do not print it on a resume or commit it. To let others in, create accounts with limited roles instead (needs the free Google Cloud CLI):

```bash
gcloud auth login
npm run set-role -- --project <project-id> --email <email> --role supervisor --create --api-key <web-api-key>
```

## Free limits, and what happens at each

| Limit | When you hit it |
|---|---|
| Render: 750 instance hours a month | Service is suspended until next month |
| Firestore: 50,000 reads, 20,000 writes, 20,000 deletes a day; 1 GiB | Requests fail until the daily reset; the gate fails closed |
| Gemini free tier: per-minute and per-day request limits | Sessions are refused; the circuit breaker opens |

An open, visible supervisor screen is the largest reader: at the 5-second poll in `deploy/render-live.yaml` it can use a day's reads in a few hours. It stops polling when the tab is hidden.

Not available without billing: Firestore TTL deletion (old sessions and events stay until you delete them), point-in-time recovery and backups.

## If it does not deploy

- Render waits for CI (`autoDeployTrigger: checksPass`). If it never starts, deploy by hand from the dashboard, or set the value to `commit`.
- `readyz` answers 503: the key file or project id is wrong. The logs name the error.
- The page loads but the voice socket is refused: `ALLOWED_ORIGINS` does not exactly match the address in the browser.
