# Design (low level)

All paths are under `src/vaniops/node/` unless shown.

## Modules

| Module | Responsibility |
|---|---|
| `main.ts`, `config.ts` | Start-up, settings, production checks |
| `gateway.ts` | HTTP routes, static files, WebSocket upgrade |
| `voice.ts` | One `Voice` per socket: auth, admission, audio, model events, lifecycle |
| `service.ts` | Shared state of an instance: session runtimes, sweep, shutdown |
| `session-runtime.ts` | The nine tools and the per-session state they use |
| `gate.ts`, `confirmation.ts`, `transcripts.ts` | Confirmation challenges and the judgement of replies |
| `work-orders.ts` | Guarded, idempotent order creation |
| `repository.ts` | `Repository` and `Permits` interfaces; memory and Firestore adapters |
| `audit.ts` | Sequenced audit events |
| `auth.ts`, `caps.ts`, `resilience.ts`, `net.ts` | Identity, limits, breaker, retry, client address |
| `live.ts`, `adk-live.ts` | `Live` interface; scripted, ADK and direct SDK adapters |
| `knowledge.ts`, `vector.ts`, `part-codes.ts` | Retrieval and part-number parsing |
| `grounding.ts`, `latency.ts`, `metrics.ts` | Claim checking and measurements |

Domain modules may not import network or cloud packages; `tests/node/arch.test.ts` enforces it.

## Socket protocol (`/ws/voice`, `protocol.ts`)

Binary frames from the client are PCM16 audio. Everything else is JSON validated by a zod union.

| Client sends | Server sends |
|---|---|
| `session.prepare`, `session.start`, `session.end` | `session.prepared`, `session.ready`, `session.closing` |
| `turn.start`, `turn.end`, `audio.stream_end`, `mic.state` | binary audio, `transcript`, `turn.complete`, `agent.interrupted` |
| `text.send`, `metric.client`, `ping` | `tool.activity`, `gate.state`, `receipt`, `latency.turn`, `error`, `pong` |

The token travels in the first message (or the `Authorization` header), never in the URL.

| Close code | Meaning |
|---|---|
| 1000, or none | Ended, or no session started in time |
| 1001 | Server restarting: reconnect and resume |
| 1008 | Sign-in failed or not sent |
| 1009 | Audio frame too large |
| 1011 | Internal error or model connection lost: reconnect and resume |
| 1013 | Refused for load, limits or backpressure: try later |

**Backpressure.** More than 256 unprocessed inbound messages, or more than 1 MiB unsent outbound, closes the socket. Audio passes a token bucket of 1.25 times real time with a 10 second burst; excess frames are dropped.

**Liveness.** The server pings every 10 seconds and terminates a socket that missed the last pong.

## HTTP API (`gateway.ts`)

| Route | Role |
|---|---|
| `GET /healthz`, `/readyz`, `/config.json`, pages, `/static/*` | None |
| `GET /api/whoami` | Any signed-in user |
| `GET /api/sessions[/:id[/events]]`, `spares`, `work-orders/:id`, `knowledge/sentences`, `flags`, `usage/today`, `latency`, `demo/*` | supervisor |
| `POST /api/permits`, `/api/permits/:asset/revoke`, `/api/flags/:id/ack` | supervisor (plant-wide permit: admin) |
| `GET /metrics`, `POST /api/admin/kill`, `/api/admin/reset-demo` | admin |

Errors are `{"error": {code, message, request_id}}`. Tools return `{success, code, error, data, hint}`; the hint tells the model what to say next (`result.ts`).

## Confirmation gate (`gate.ts`)

```mermaid
stateDiagram-v2
    [*] --> CREATED: request
    CREATED --> ARMED: model turn ended and asked the question
    CREATED --> STALE: interrupted
    CREATED --> EXPIRED: 60 s
    ARMED --> AFFIRMED: plain yes
    ARMED --> NEGATED: no
    ARMED --> UNCLEAR: anything else
    ARMED --> STALE: model moved on, or reconnect
    ARMED --> EXPIRED: 45 s
    CREATED --> SUPERSEDED: newer request
    ARMED --> SUPERSEDED: newer request
    AFFIRMED --> CONSUMED: order created
    AFFIRMED --> SUPERSEDED: newer reserve request
```

**Arming.** A challenge is armed only when a model turn that produced output ends and its transcript passes `asksQuestion`: a yes-or-no form, the right topic (lockout or reservation), the asset's digits and, for a part, the bearing's digits without the other variant's suffix. The transcript position at that moment is the *marker*; only words heard after it can answer.

**Reading the reply.** `resolve` waits for 400 ms without new transcript (at most 2.5 s), then classifies the words after the marker.

**Classification** (`classifyReply`). `AFFIRM` needs an approval word, no negation, no question mark, and **every** word on the approval list. No approval word and a negation gives `NEGATE`. Everything else, including more than 15 words, gives `UNCLEAR`.

**Ordering of writes.** A "no" to the lockout removes the stored acknowledgement before anything else. A "yes" grants nothing until `gate.resolved` is in the audit log. If that write fails the result is `UNCLEAR`.

## Work order (`work-orders.ts`, `repository.ts`)

Checks, in order: arguments, session live, asset bound to session, lockout acknowledged, audit queue flushed, permit active, challenge is an unexpired `AFFIRMED` reservation for this asset and part, part resolves exactly and fits the asset.

Then one Firestore transaction:

1. Read the idempotency key, the spare, the year's counter and the permit documents.
2. Key exists: return the existing order (`already_exists`).
3. No active permit: `permit_inactive`. No stock: `out_of_stock`.
4. Otherwise increment `reserved` and the counter, and create the order, reservation, key and two audit events.

`key = sha256(session | asset | part)`, so repeating an approval never reserves twice, even when the first reply was lost. Within one instance, orders for the same part are also queued (64 lanes) to avoid transaction retries. The model is told the order number only after the commit.

If the transaction does not answer within 2 s the tool says the outcome is unknown and that calling again is safe; it never says nothing was reserved.

## Audit (`audit.ts`)

- `emit`: queued and written in batches every 250 ms; dropped and counted if the queue (2,000) is full or the write fails.
- `critical`: awaited; the caller stops if it fails.
- `seq` is the current time in milliseconds, pushed forward when two events share one. It is the document id and is written with `create`, so a clash between writers fails instead of overwriting.

## Sessions

`live → disconnected → live` (resume) or `ended`. The stage shown to the supervisor is `DIAGNOSE → ACK → PERMIT → RESERVE → COMMIT → DONE`.

**Resume** requires the same owner and asset, within the session's maximum length. It passes admission (kill switch, capacity, budget) without counting a new session, reloads challenges, evidence and committed orders from the store, and marks unanswered challenges stale.

**End** releases a demo session's stock *before* marking it ended, so a failed release is retried by the sweep. The sweep runs at most every 30 s for demo sessions idle for 10 minutes.

## Concurrency

Node runs one thread, so the hazards are interleavings across `await`. `Serial` (a promise chain) orders them:

| Queue | Protects |
|---|---|
| `input`, `output` per socket | Message and model-event order |
| `gateUpdates` per socket | Gate state and stage sent in order |
| `usageQueue` per socket | No audio minute billed twice |
| `admission` per instance | Capacity check and slot claim are one step |
| `writes` in audit | Batches written in order |
| reservation lanes | Less contention per part |

`claimed` stops two sockets driving one session on an instance.

## Limits (`caps.ts`, `resilience.ts`)

| Limit | Scope | Default |
|---|---|---|
| Daily spend and audio minutes | All instances | Off; required in production |
| Sessions per user (or address) per hour | All instances | 10 |
| Concurrent sessions, sessions per hour | Instance | 5, 30 |
| Session length | Session | 600 s |
| Warm connections per person | Instance | 2 held, 6 a minute |
| Failed sign-ins per address | Instance | 30 a minute |

If the shared counters cannot be read, the session is refused.

## Retrieval and grounding

BM25 (k1 1.2, b 0.75) over procedure sentences with Hinglish synonyms and light stemming; "step 3" is a direct lookup; every hit brings its safety prerequisites transitively. With Firestore vectors enabled, a low-confidence or Devanagari query is also searched by embedding and the lists are merged by reciprocal rank fusion, with a 400 ms deadline and fallback to BM25.

The grounding monitor extracts part numbers, bins, tickets, step numbers and order numbers from the model's transcript and marks each `verified` or `violation` against what tools returned in this session. A violation raises a flag.

## Testing

| Layer | Where |
|---|---|
| Unit and integration; 100% branch coverage required on gate, classifier and work orders | `make test` |
| Property tests (part parsing, negation never affirms, ledger invariants) | `tests/node/properties.test.ts` |
| Races | `tests/node/write-races.test.ts` |
| One contract run against both storage adapters | `repo-cases.ts`, `memory-repo.contract.test.ts`, `firestore.contract.ts` |
| Browser with real audio worklets | `make e2e` |
| Latency and size budgets | `make perf`, `token-budget.test.ts` |
| Load | `npm run loadtest` |
