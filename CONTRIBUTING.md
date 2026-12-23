# Contributing

Issues and pull requests are welcome.

## Set up

Node 24 or newer (`.nvmrc`). No cloud account or API key is needed.

```bash
npm ci
npm run demo      # http://localhost:8080/demo
```

## Before you open a pull request

```bash
make check        # types and dependency audit
make test         # unit and integration tests
make perf         # latency budgets
make e2e          # browser tests (npx playwright install chromium once)
```

- Add a test for every behaviour you change. The confirmation gate, reply classifier and work orders must stay at 100% branch coverage.
- A change to `confirmation.ts` needs a case in `tests/fixtures/confirmation_cases.yaml`. When in doubt the gate must refuse.
- Keep domain modules free of network and cloud imports (`tests/node/arch.test.ts`).
- Write commit subjects in the imperative ("Add", "Fix"), and say why in the body.
- Never commit secrets, `.env` files or real plant data.

Report security problems privately: see [SECURITY.md](SECURITY.md).
