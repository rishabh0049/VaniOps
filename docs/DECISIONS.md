# Design decisions and trade-offs

Each entry: the choice, what was rejected, what it costs, and what would change it. File names are under `src/vaniops/node/`.

## 1. The server decides what gets written

**Choice.** The model proposes; a server-held state machine and a transaction decide (`gate.ts`, `work-orders.ts`).
**Rejected.** Prompt instructions alone ("only call this after they agree"). A model can skip or misread them.
**Cost.** More turns, more state, and sometimes a repeated question.
**Would change for** reads and reversible actions, which need no gate.

## 2. Fixed rules judge the yes, not a second model

**Choice.** Word lists, failing closed (`confirmation.ts`).
**Rejected.** An LLM judge: slower, costs money per reply, can be argued into yes, and cannot be tested exhaustively.
**Cost.** Natural approvals outside the list ("sure, why not") are asked again. Each new language needs its own list.
**Would change for** many languages: a small classifier trained on labelled replies, with the rules kept as a veto.

## 3. Check that the question was really asked

**Choice.** A challenge arms only if the model's own transcript contains a yes-or-no question naming the action, asset and part.
**Rejected.** Arming after any model speech, which lets a "haan" to something else approve a reservation. Requiring the exact sentence, which breaks on any paraphrase.
**Cost.** A heuristic. Unusual wording or transcription leads to a re-ask, and the live API does not promise that transcript text arrives before the turn ends. `GATE_REQUIRE_QUESTION_CHECK=false` turns it off.
**Would change for** higher stakes: play a server-synthesised question, so there is nothing to verify.

## 4. Native speech-to-speech model

**Choice.** Gemini Live with transcripts on the side.
**Rejected.** Speech-to-text, text model, text-to-speech. Easier to inspect, but three hops of latency and worse with mixed Hindi and English.
**Cost.** Transcripts are a by-product, not the model's input, so the gate judges a separate transcription. One provider.
**Would change if** auditors required that the judged text is exactly what the model received.

## 5. The gateway proxies the model

**Choice.** Browser to gateway to model.
**Rejected.** Browser to model with a short-lived token: less latency and server bandwidth, but tools, limits and audit would depend on the client.
**Cost.** Every audio frame passes through the server, which sets the capacity ceiling ([CAPACITY.md](CAPACITY.md)).

## 6. WebSocket and raw PCM, not WebRTC

**Choice.** One socket carries audio and control; AudioWorklets capture and play.
**Rejected.** WebRTC: better on lossy networks, but needs signalling and a media server.
**Cost.** TCP delays everything behind a lost packet; 256 kbit/s upstream with no compression.
**Would change for** poor mobile coverage in a real plant.

## 7. One Node process, ordering by promise queues

**Choice.** An event loop and `Serial` queues.
**Rejected.** Worker threads or a second language for audio: the work is mostly waiting on the network.
**Cost.** One core per instance; a slow synchronous step stalls every session. Scale by adding instances.

## 8. Firestore

**Choice.** Serverless, transactions, a permanent free quota, an emulator for tests.
**Rejected.** Postgres: better for reporting and constraints, but needs a running server or a free tier that sleeps or expires.
**Cost.** Billed per document read (so polling screens are bounded), no joins, constraints live in code, TTL and backups need billing. The per-year order counter is one document, which caps sustained order creation at roughly one a second.
**Would change for** real inventory integration or reporting: Postgres, with a unique constraint as the idempotency key.

## 9. Idempotency from the request's meaning

**Choice.** `sha256(session | asset | part)`, checked inside the transaction.
**Rejected.** A random key from the client or model, which a retry may not repeat.
**Cost.** One session cannot reserve two of the same bearing.
**Would change if** quantities were needed: add quantity to the approval and the key.

## 10. Permit checked inside the write transaction

**Choice.** The transaction reads the permit documents (`repository.ts`).
**Rejected.** Checking only before it, which leaves a window where a revoked permit still produces an order.
**Cost.** Two more reads per order.

## 11. Two audit tiers and time-based sequence numbers

**Choice.** Approvals are written before acting; everything else is batched. `seq` is a millisecond clock (`audit.ts`).
**Rejected.** Writing every event synchronously (adds database latency to every turn). A shared counter per session (a transaction per event).
**Cost.** Best-effort events can be lost, and are counted. Sequences have gaps, rely on roughly agreeing clocks, and a reader paging by `after_seq` can miss a late event from another instance.
**Would change for** a compliance-grade trail: write through a durable queue.

## 12. Interfaces for storage and model

**Choice.** `Repository`, `Permits` and `Live`, each with a fake (`repository.ts`, `live.ts`).
**Cost.** Two storage implementations to keep equal; one set of contract cases runs against both.
**Gain.** Tests and local development need no cloud account and cost nothing.

## 13. Shared limits only where money or fairness needs them

**Choice.** Daily budget and per-user hourly limit in Firestore; concurrency per instance.
**Rejected.** A global concurrency counter: a write on every connect and disconnect, and leaked slots after crashes.
**Cost.** The global ceiling is per-instance limit times maximum instances.
**Would change for** a strict global limit: leases with expiry in Redis.

## 14. Keyword search first

**Choice.** BM25 in memory; vectors optional (`knowledge.ts`).
**Rejected.** Embedding every query: latency and cost for a corpus of 25 sentences.
**Cost.** Misses paraphrases that no synonym covers.
**Would change for** a large, varied corpus: hybrid search by default, with an evaluation set.

## 15. Stateless sign-in

**Choice.** Verify Firebase ID tokens with Google's public keys; role in a claim (`auth.ts`).
**Rejected.** Server sessions, or own passwords.
**Cost.** Removing a role takes up to an hour. The shared token for demos has no identity and full rights.

## 16. ADK, with one adapter layer

**Choice.** Google's agent kit runs the tool loop; `GatewayGemini` adds what it does not expose (`adk-live.ts`).
**Rejected.** The raw SDK only, which `live.ts` also implements.
**Cost.** Depends on ADK internals, so its version is pinned exactly and upgrades need a live smoke test.

## 17. Plain JavaScript in the browser

**Choice.** No framework and no build step; strict CSP (`src/vaniops/web/`).
**Cost.** Manual DOM code that would not scale to a large interface.

## 18. Free hosting for the demo, Terraform for the production design

**Choice.** Render and Firebase Spark for the demo; Cloud Run in Terraform as the production shape.
**Cost.** The demo sleeps, has one small instance and no backups. The Terraform has not been applied to a real project.
