<div align="center">

# VaniOps

**A voice assistant for maintenance workers, where the AI can talk but only the server can write.**

[![CI](https://github.com/rishabh0049/VaniOps/actions/workflows/ci.yml/badge.svg)](https://github.com/rishabh0049/VaniOps/actions/workflows/ci.yml)
[![CodeQL](https://github.com/rishabh0049/VaniOps/actions/workflows/codeql.yml/badge.svg)](https://github.com/rishabh0049/VaniOps/actions/workflows/codeql.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-24-339933.svg)](.nvmrc)

[Quick start](#quick-start) · [How it stays safe](#how-it-stays-safe) · [Architecture](docs/ARCHITECTURE.md) · [Deploy for free](docs/DEPLOY.md)

![VaniOps demo console](docs/assets/demo.png)

</div>

A worker describes a fault in Hindi, Hinglish or English while their hands stay on the machine. VaniOps finds the repair procedure, past tickets and spare stock, and can raise a work order that reserves the part.

Speech recognition and language models make mistakes, so the model never writes on its own judgement. A server-held gate requires all three of:

1. the worker confirming the lockout,
2. a permit issued by a supervisor,
3. the worker approving the exact part after hearing it read back.

## Quick start

Run your own public demo on Render's free plan: [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/rishabh0049/VaniOps)

Or run it locally:

Needs [Node 24](https://nodejs.org) or newer on Linux, macOS or WSL. **No API key or cloud account.**

```bash
git clone https://github.com/rishabh0049/VaniOps.git
cd VaniOps
npm ci
npm run demo
```

Open <http://localhost:8080/demo>, press **Start** and play the scripted clips. The demo uses a scripted model and in-memory data, and listens on your machine only.

| Page | What it shows |
|---|---|
| `/demo` | The full flow with scripted audio, latency and grounding receipts |
| `/voice` | The worker's microphone view |
| `/supervisor` | Sessions, audit trail, permits, flags and usage |

To talk to real Gemini Live, copy `.env.example` to `.env`, set `GOOGLE_API_KEY` ([free key](https://aistudio.google.com)) and run `make run-live`.

## How it stays safe

```mermaid
flowchart LR
    W[Worker] <-->|audio| G[Gateway]
    G <--> M[Gemini Live]
    M -->|proposes| C{Confirmation gate}
    S[Supervisor] -->|permit| C
    C -->|all checks pass| T[(One transaction)]
    T --> A[Audit trail]
```

- The gate arms only after the assistant is heard asking the question.
- The reply must be a plain yes. Negations, questions and "yes, later" are asked again.
- The permit is re-read inside the write transaction.
- Retries never reserve a part twice.
- The order number is spoken only after it is saved.

The gate reads speech-to-text transcripts, so it is only as good as the transcription. See [limitations](docs/LIMITATIONS.md).

## Engineering

| Area | What is here |
|---|---|
| Real-time | WebSockets, AudioWorklets, barge-in, backpressure, resume on another instance |
| Reliability | Idempotent transactions, circuit breaker, deadlines, graceful shutdown |
| Security | Firebase sign-in with roles, two-person rule, rate and spend limits, strict CSP |
| Observability | Structured logs, Prometheus metrics, turn latency, audit events |
| Testing | 500+ tests, property and race tests, browser tests, 100% branch coverage on the safety modules |
| Performance | About 400 concurrent sessions per core with a scripted model ([method](docs/CAPACITY.md)) |
| Delivery | CI, CodeQL, secret scanning, Docker, Render blueprint, Terraform for Google Cloud |

**Stack:** TypeScript, Node, Gemini Live with Google ADK, Firestore, Firebase Auth, plain JavaScript in the browser.

## Documentation

| Document | Contents |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Components, data, threat model, scaling |
| [Design](docs/DESIGN.md) | Protocol, API, state machine, transaction, concurrency |
| [Decisions](docs/DECISIONS.md) | What was chosen, what it costs, what would change it |
| [Deploy for free](docs/DEPLOY.md) | Render and Firebase, step by step |
| [Production](docs/PRODUCTION.md) and [runbook](docs/RUNBOOK.md) | Operating on Google Cloud |

## Development

```bash
make check    # types and dependency audit
make test     # unit and integration tests
make perf     # latency budgets
make e2e      # browser tests (npx playwright install chromium once)
```

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## Status

All procedures, tickets, stock and permits are fictional sample data. VaniOps has not been used in a real plant, and it records an isolation acknowledgement rather than verifying isolation.

## License

[Apache License 2.0](LICENSE). Bundled fonts and icons keep their own licences: see [THIRD_PARTY.md](THIRD_PARTY.md).
