.PHONY: setup check build test test-fs perf e2e run run-live seed embed smoke deploy-check
URL ?= http://localhost:8080
SMOKE_MODE ?= fake
FIRESTORE_EMULATOR_HOST ?= 127.0.0.1:8089
UNIT := 'dist/tests/node/*.test.js'
COVER := --experimental-test-coverage --test-coverage-branches=100 --test-coverage-include='dist/src/vaniops/node/gate.js' --test-coverage-include='dist/src/vaniops/node/confirmation.js' --test-coverage-include='dist/src/vaniops/node/work-orders.js'

setup:
	npm ci && npx playwright install chromium
check:
	npm run check && npm audit --omit=dev --audit-level=high && (if command -v gitleaks >/dev/null; then gitleaks git --redact --no-banner . ; else echo "gitleaks not installed - skipped"; fi)
build:
	npm run build
test: build
	node --test $(COVER) $(UNIT)
test-fs: build
	FIRESTORE_EMULATOR_HOST=$(FIRESTORE_EMULATOR_HOST) node --test dist/tests/node/firestore.contract.js
perf: build
	node --test dist/tests/node/gateway.perf.js
e2e: build
	node --test --test-timeout=300000 dist/tests/node/browser.e2e.js
run: build
	node --enable-source-maps dist/src/vaniops/node/main.js
run-live: build
	LIVE_BACKEND=adk ENV=dev PORT=18800 ALLOWED_ORIGINS=http://localhost:18800,http://127.0.0.1:18800 MAX_SESSION_SECONDS=300 MAX_CONCURRENT_SESSIONS=2 MAX_SESSIONS_PER_HOUR=50 MAX_SESSIONS_PER_IP_PER_HOUR=50 DAILY_MAX_SPEND_USD=5 DAILY_MAX_AUDIO_MINUTES=60 node --enable-source-maps dist/src/vaniops/node/main.js
seed: build
	node dist/scripts/node/seed.js
embed: build
	node dist/scripts/node/embed.js
smoke: build
	node dist/scripts/node/smoke.js --url "$(URL)" --mode "$(SMOKE_MODE)"
deploy-check: build
	node dist/scripts/node/deploy-check.js
