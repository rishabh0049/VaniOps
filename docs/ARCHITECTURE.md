# Architecture (high level design)

Module-level detail is in [DESIGN.md](DESIGN.md), and the reasoning behind the main choices in [DECISIONS.md](DECISIONS.md).

## Problem

A maintenance worker has both hands on a machine and speaks Hindi, Hinglish or English. They need the repair procedure, past tickets and spare stock, and sometimes a work order that reserves a part. Speech recognition and language models are sometimes wrong, so the model must not be able to write anything on its own judgement.

**Goals**

- Spoken conversation with barge-in, over an ordinary browser.
- No order without all of: the worker's lockout acknowledgement, an active permit issued by a supervisor, and the worker's yes to the exact part.
- Every decision that led to a write is in an audit trail.
- Runs with no cloud account (scripted model, in-memory store) and runs in production on managed services.

**Not goals:** verifying isolation physically, or replacing a plant's maintenance or permit system. Stock and permits are sample data.

## Components

```mermaid
flowchart LR
    subgraph Browser
      W[Voice page<br/>AudioWorklets]
      S[Supervisor page]
    end
    subgraph Gateway["Node gateway (one process per instance)"]
      V[Voice bridge<br/>one per socket]
      H[HTTP API]
      R[Tool runtime<br/>one per session]
      G[Confirmation gate]
      O[Work orders]
      A[Audit]
      K[Knowledge<br/>BM25 in memory]
    end
    L[Gemini Live]
    F[(Firestore)]
    I[Firebase Auth]

    W <-->|WSS: PCM + JSON| V
    S -->|HTTPS| H
    V <-->|audio, transcripts, tool calls| L
    V --> R
    R --> G
    R --> O
    R --> K
    G --> F
    O --> F
    A --> F
    H --> F
    W -.sign in.-> I
    V -.verify token with public keys.-> I
```

The browser never talks to the model. The gateway owns the model connection, so tools, the gate, limits and the audit trail all run where the user cannot change them.

## A voice turn

1. The browser captures 16 kHz mono audio and sends 20 ms PCM frames over the socket.
2. The gateway checks size and rate, then forwards them to Gemini Live.
3. The model replies with 24 kHz audio, transcripts of both sides, and tool calls.
4. Tool calls run in the gateway against local knowledge and Firestore; results go back to the model.
5. Audio goes to the browser as it arrives. Speaking over it interrupts it.

## A guarded write

```mermaid
sequenceDiagram
    participant W as Worker
    participant M as Model
    participant G as Gate
    participant Sup as Supervisor
    participant DB as Firestore

    M->>G: request_confirmation(isolation_ack)
    G-->>M: question to ask
    M->>W: asks it aloud
    Note over G: model turn ends: arm only if the question was asked
    W->>M: "haan"
    M->>G: resolve_confirmation
    G->>DB: audit answer, then record acknowledgement
    Sup->>DB: issue permit for this session
    M->>G: request_confirmation(reserve_part)
    M->>W: reads back the part
    W->>M: "haan"
    M->>G: resolve_confirmation
    M->>DB: open_work_order (one transaction)
    DB-->>M: order number
    M->>W: speaks the number
```

The gate never takes the model's word for what the worker said. It reads the transcript itself and classifies it with fixed rules.

## Data

| Collection | Holds | Written by |
|---|---|---|
| `sessions/{id}` | Owner, asset, status, stage, acknowledgements, evidence ids | Gateway |
| `sessions/{id}/challenges` | Each confirmation and its state | Gate |
| `sessions/{id}/events` | Append-only audit trail | Audit |
| `permits/{asset}__{scope}` | Permit for one session, or plant-wide | Supervisor API |
| `spares`, `work_orders`, `reservations`, `idempotency`, `counters` | Stock ledger and orders | One transaction per order |
| `usage/{day}`, `ratelimits` | Limits shared by all instances | Admission |
| `flags` | Escalations for the supervisor | Tools, grounding monitor |

## Trust boundaries and threats

Untrusted: the browser and everything it sends, the model and everything it says or calls, and transcripts.

| Threat | Control | What remains |
|---|---|---|
| Model invents an approval | Server-held challenge, armed only after the question, reply read from the transcript | Transcription errors |
| Model speaks a wrong part or bin | Grounding monitor marks it against the records | Marked after it was spoken |
| Forged or replayed identity | Firebase token signature, issuer, audience, expiry, RS256; roles checked on each call | A role removal applies within an hour |
| Approving your own permit | Two-person rule on session owner | Shared token has no identity |
| Cross-site requests | Bearer header only, origin check on the socket, JSON content type | |
| Script injection | `textContent` only, CSP without inline script | A token in session storage if that failed |
| Id used as a database path | Ids limited to `[A-Za-z0-9_-]` | |
| Running up the model bill | Daily caps, hourly limits, audio rate limit, session length, kill switch | Caps can be passed slightly by sessions already running |
| Token guessing | Constant-time compare, throttle per address (IPv6 /64) | Throttle is per instance |
| Direct database access | Firestore rules deny all clients | |

## Scaling and failure

- **Scaling out.** Anything two instances must agree on is in Firestore. An instance holds only its sockets and a cache of its sessions. Concurrent-session and hourly-total limits are per instance, so the global ceiling is that limit times the instance count.
- **Capacity.** With a scripted model, one process on one core held about 400 sessions before latency rose ([CAPACITY.md](CAPACITY.md)). With the live model it has not been measured.
- **Model down.** One retry with jitter, then a circuit breaker refuses new sessions for 30 seconds.
- **Database down.** Admission and the gate fail closed. Best-effort audit events are dropped and counted.
- **Instance restart.** The client is told to reconnect and resumes the session from the store. A confirmation that was waiting for an answer is discarded and asked again.

## Deployments

The public demo ([`render.yaml`](../render.yaml)) is a third, smaller shape: scripted model, in-memory data and no sign-in, so it holds nothing to steal and nothing that can be billed. Visitors get supervisor rights over their own session only.

| | Free demo | Reference production |
|---|---|---|
| Compute | Render free web service, one instance | Cloud Run, 0 to N instances |
| Data and sign-in | Firebase Spark | Firestore with PITR and backups, Identity Platform |
| Secrets | Render environment and secret file | Secret Manager |
| Release | Render deploys after CI passes | Canary with automatic rollback |
| Defined in | [`deploy/render-live.yaml`](../deploy/render-live.yaml), [DEPLOY.md](DEPLOY.md) | [`infra/terraform`](../infra/terraform/README.md), [PRODUCTION.md](PRODUCTION.md) |
