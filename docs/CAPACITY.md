# Capacity

How many voice sessions one instance holds, how that was measured, and what is not yet known. Read this before changing `max_sessions_per_instance`.

## The short answer

With a **scripted model** (no Gemini calls), one Node process on one CPU core:

- holds about **400 concurrent sessions** with answers about as fast as at no load (turn time p95 436 ms, against 405 ms with a handful of sessions);
- degrades from there (p95 about 1 s at 600);
- is **saturated at about 800** (its one thread is at 100% CPU, turn p95 about 2 s).

With the **live model** each session also encodes and forwards audio to Gemini and decodes what comes back, so a core holds fewer. That has **not been measured**. Terraform therefore starts at **40 sessions per instance** and scales out with `max_instances`. Raise it only after running the load test against the live model (below).

## What was measured

Date: 15 Dec 2026. One machine (12 cores, 10 GB, WSL2) running the gateway and the load generators together; Node 22; scripted model (`LIVE_BACKEND=fake`, `FAKE_TIME_SCALE=0`), in-memory store, limits raised. Each virtual worker repeats: connect, start a session, wait for the greeting, say three lines, then stay connected streaming 20 ms microphone frames for 8 seconds, then end the session and start again. The load was split over several generator processes so the generator was not the limit. "Turn" is the time from sending a line to the end of the reply. One line in each journey is the worker's "haan", and the safety gate deliberately waits for 400 ms of quiet speech (`REPLY_QUIET_MS`) before it resolves a confirmation, so one turn in three has a 400 ms floor. That is why p95 sits near 405 ms even at low load while p50 is a few milliseconds.

| Concurrent workers | Sessions run | Failed | Ready p95 | Turn p50 | Turn p95 | Turn p99 | Server memory |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 380 | 0 | 2.8 ms | 5.7 ms | 405 ms | 407 ms | 193 MB |
| 200 | 760 | 0 | 2.7 ms | 16.5 ms | 411 ms | 415 ms | 260 MB |
| 400 | 1,516 | 0 | 10 ms | 52 ms | 436 ms | 480 ms | 341 MB |
| 600 | 2,163 | 0 | 45 ms | 386 ms | 967 ms | 1,197 ms | 372 MB |
| 800 | 2,432 | 0 | 784 ms | 783 ms | 2,125 ms | 2,186 ms | 537 MB |

Server CPU was sampled during the 800 run: the process held 100 to 113% (one saturated core plus helper threads). Event-loop delay stayed under about 36 ms (p99).

Each row is one run on a freshly started server. Run-to-run differences of about 20% at the high end are normal on a shared machine.

**Soak.** 300 concurrent workers for 3 minutes: 3,408 sessions, 0 failures, turn p95 flat at 406 ms, memory levelled off at about 345 MB (the in-memory store keeps events, which Firestore holds in production), and every gauge (active sessions, audit queue, prepared connections) returned to zero afterwards. No audit events were dropped.

**What the profile showed.** About a fifth of the time is the operating system writing many small audio frames to sockets; there is no single hot function to remove. The ceiling is the cost of streaming audio in both directions on one thread.

## A bug the load test found

An earlier run degraded badly as sessions accumulated (ready time p95 near 9 s after about 1,000 sessions). The cause was the cleanup sweep that ran at every session start: the in-memory store returned already-ended sessions as "stale" and the sweep re-processed all of them each time. The store now matches Firestore's behaviour (ended sessions are never stale), and the sweep runs in the background at most every 30 seconds, off the session-start path. A repository contract test covers it.

## What is not known

- **Live-model capacity per core.** Not measured. Use the procedure below.
- **Firestore under load.** The scripted runs used the in-memory store. In production each session start performs a few Firestore operations (limit check, daily counter, session record, a sweep query at most every 30 s per instance) and each audit event is written in batches. Expected to be well inside Firestore's limits at hundreds of sessions, but not measured here.
- **A real scale-out.** The Cloud Run autoscaling behaviour (how fast instances appear, how session affinity behaves) has not been observed.
- **Gemini's own quota.** The number of concurrent Live sessions your project may open is a Google quota and is usually the real ceiling. Check it before raising `max_instances`.
- **Other hardware.** Numbers will differ on Cloud Run's CPUs.

## Re-measuring against the live model

Run a staging instance with real credentials and conservative caps, then drive it from a separate machine so the generator does not compete for CPU:

```
npm run build
SHARED_TOKEN=<admin token for staging> npm run loadtest -- --url https://<staging-url> --sessions 20 --ramp-s 20 --duration-s 120 --hold-s 20 --allow-rejections --max-p95-turn-ms 2500
```

The tool needs an admin token to read the server's own event-loop delay and memory. It sends real audio frames of silence plus typed lines, so it exercises the connection and the tool calls; **it spends real money** on the live model, so keep `--sessions` and `--duration-s` small and set `DAILY_MAX_SPEND_USD` on the staging service first. Increase `--sessions` in steps until p95 turn time or CPU (on the dashboard) reaches its limit, then set `max_sessions_per_instance` to about 60% of that count.

Against a local scripted gateway (no cost):

```
make run   # in one terminal, with LIVE_BACKEND=fake FAKE_TIME_SCALE=0 and raised MAX_* limits
SHARED_TOKEN=<token> npm run loadtest -- --sessions 200 --ramp-s 10 --duration-s 30
```

The tool exits 1 if more than 1% of sessions fail, if sessions are refused by the limits (unless `--allow-rejections`), or if p95 turn time is above `--max-p95-turn-ms`. Above about 300 sessions, run several generator processes at once.

## Sizing the whole service

`global concurrent sessions <= max_instances x max_sessions_per_instance`

Pick `max_sessions_per_instance` from the live-model test, `max_instances` from the busiest expected moment (a shift start) plus headroom, and check the product against Gemini's quota and against `daily_max_spend_usd`: ten minutes of conversation costs about seven cents at the rates in `data/config/pricing.yaml`, so 100 sessions of ten minutes is about seven dollars. Keep `min_instances` at 1 in production so the first worker of the day does not wait for a cold start.
