<div align="center">

# VaniOps

**A voice assistant for maintenance workers, where the AI can talk but only the server can write.**

[![CI](https://github.com/rishabh0049/VaniOps/actions/workflows/ci.yml/badge.svg)](https://github.com/rishabh0049/VaniOps/actions/workflows/ci.yml)
[![CodeQL](https://github.com/rishabh0049/VaniOps/actions/workflows/codeql.yml/badge.svg)](https://github.com/rishabh0049/VaniOps/actions/workflows/codeql.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-24-339933.svg)](.nvmrc)

**[Try the live demo](https://vaniops-demo.onrender.com/demo)** (scripted, not AI)

[Quick start](#quick-start) · [Use your own key](#use-real-ai-with-your-own-key) · [How it stays safe](#how-it-stays-safe) · [Architecture](docs/ARCHITECTURE.md) · [Deploy for free](docs/DEPLOY.md)

![VaniOps demo console](docs/assets/demo.png)

</div>

A worker describes a fault in Hindi, Hinglish or English while their hands stay on the machine. VaniOps finds the repair procedure, past tickets and spare stock, and can raise a work order that reserves the part.

Speech recognition and language models make mistakes, so the model never writes on its own judgement. A server-held gate requires all three of:

1. the worker confirming the lockout,
2. a permit issued by a supervisor,
3. the worker approving the exact part after hearing it read back.

## Live demo

<https://vaniops-demo.onrender.com/demo>

> **The public demo is not AI.** The assistant follows a fixed script and plays along only with the provided audio clips; it does not understand what you say or type. This is deliberate: the public server holds no API key, so there is nothing to leak and nothing anyone can run up a bill on. The gate, permits, stock and work orders around the script are the real server code. For real AI, [use your own key](#use-real-ai-with-your-own-key).

1. Press **Start**.
2. Play **Housing se grinding**, then **Haan**, then **Reserve 6205-2RS**.
3. Press **Issue mock permit**.
4. Play **Permit issued**, then **Haan**. A work order appears.

The script has no voice of its own, so your browser reads the assistant's lines aloud; how it sounds depends on your device.

The free server sleeps when idle, so the first visit can take about a minute.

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

## Use real AI with your own key

Run it on your own machine, where the key stays yours.

1. Create a free key at [Google AI Studio](https://aistudio.google.com).
2. In your clone:
   ```bash
   npm ci
   cp .env.example .env
   ```
3. Set `GOOGLE_API_KEY=<your key>` in `.env`. The file is git-ignored: never commit it.
4. Start it:
   ```bash
   make run-live
   ```
5. Open <http://localhost:18800/voice> and allow the microphone. Say the fault in Hindi, Hinglish or English.

Data stays in memory. On the free tier Google may use what you send to improve its products, so stick to the sample data. The confirmation rules are tested with the scripted model and not yet against live Gemini; `make smoke SMOKE_MODE=live URL=http://localhost:18800` checks the guarded flow. To host it with your key, keep it behind sign-in: see [deploying](docs/DEPLOY.md). Do not add a key to the public demo.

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
