# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
"Report a vulnerability" button on the repository's Security tab rather than a
public issue. Include the affected component, steps to reproduce and the impact.

## Scope and data

All maintenance records, permits, stock and work orders in this repository are
fictional sample data. Never commit real plant data, API keys, tokens or
`.env` files. Secrets belong in a local `.env` file (git-ignored) or a secret
manager.

## Hardening in the code

- Production mode (`ENV=prod`) refuses to start without a way to sign in (a
  shared token or Firebase sign-in), https-only allowed origins, usage caps,
  Firestore and the Live backend.
- Sign-in with Firebase ID tokens verified on the server (signature, issuer,
  audience, expiry, RS256 only), roles (worker, supervisor, admin) enforced on
  every route and on voice sessions, and a two-person rule: a supervisor cannot
  approve a permit for a session they opened. Tokens are never accepted from a
  URL, and no account can register itself. Repeated failed sign-ins from one
  address are throttled.
- Client-supplied ids are restricted to plain tokens, so none can address another
  database document; request bodies must be declared as JSON.
- With no sign-in configured the server listens on the local machine only.
- Origin checks, request and WebSocket frame size limits, header and request
  timeouts, schema validation (zod) on every message, and usage limits that all
  instances share: daily spend and audio minutes, and sessions per user per
  hour. The client address used for limits comes only from the proxy hops you
  configure.
- If the voice model is down, a circuit breaker refuses new sessions quickly and
  tells the worker plainly. If the limits cannot be checked, sessions are refused.
- Structured logs carry a request id; query tokens are redacted, and tokens, keys
  and passwords are never logged.
- Infrastructure is code (`infra/terraform`): a runtime account with only the
  Firestore and model roles, secrets in Secret Manager read only by that account,
  and a deploy pipeline with no stored keys. Only this repository's `main` branch
  can use its account, which can manage Cloud Run services, read logs, push
  images and run as the runtime account. See [docs/PRODUCTION.md](docs/PRODUCTION.md).
- The Firestore security rules deny all direct client access; only the server's
  service account reads or writes data.
- Responses carry a Content-Security-Policy with no inline script or style,
  `nosniff`, `no-referrer`, same-origin opener and resource policies, and
  anti-framing headers.
- The container runs as a non-root user and its build context excludes `.env*`.
