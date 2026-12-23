import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import { parse as yaml } from "yaml";
import { z } from "zod";
import { allows, bearer, type Principal, type Role } from "./auth.js";
import { isPublicBuild, listenHost, splitCsv, type Settings } from "./config.js";
import { gateState } from "./gate.js";
import { publicSpare } from "./models.js";
import { rateKey, requestIp } from "./net.js";
import { ID_PATTERN, KillBody, PermitIssueBody, PermitRevokeBody, ResetDemoBody } from "./protocol.js";
import { hints } from "./result.js";
import { Service, type ServiceOptions } from "./service.js";
import { debug, describeError, error as logError, info, newId, redactUrl, requestUrl, round, setLogLevel, warn } from "./util.js";
import { Voice } from "./voice.js";

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const missing = (message = "no such resource") => new ApiError(404, "NOT_FOUND", message);
const invalid = (message: string) => new ApiError(422, "INVALID_ARGUMENT", message);
const sessionMissing = () => new ApiError(404, "SESSION_NOT_FOUND", "no matching active demo session");
const pages = new Set(["voice", "supervisor", "demo", "login"]);
const apiGroups = new Set(["sessions", "spares", "work-orders", "knowledge", "demo", "flags", "usage", "latency", "permits", "admin", "whoami"]);
const quietRoutes = new Set(["healthz", "readyz", "static", "page"]);
const web = resolve("src/vaniops/web");
const mime: Record<string, string> = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".wav": "audio/wav", ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2"};

// Scripts and styles come only from this server, never inline; everything else is denied by default.
// The sign-in page talks to Google's identity endpoints directly, so those two origins are allowed only when it is set up.
export function securityHeaders(cfg: Settings): Record<string, string> {
  const identity = cfg.firebase_web_api_key ? " https://identitytoolkit.googleapis.com https://securetoken.googleapis.com" : "";
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; " +
      `img-src 'self' data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'${identity}; ` +
      "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...(cfg.env === "prod" || cfg.open_sandbox ? {"Strict-Transport-Security": "max-age=63072000; includeSubDomains"} : {}),
  };
}

type Headers = Record<string, string>;

function json(headers: Headers, res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, {...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"});
  res.end(JSON.stringify(body));
}

async function body<S extends z.ZodType>(req: IncomingMessage, schema: S): Promise<z.output<S>> {
  // A cross-site page cannot send this content type without a preflight the server never approves.
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new ApiError(415, "INVALID_ARGUMENT", "send the body as application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 32_768) throw new ApiError(413, "INVALID_ARGUMENT", "request body is too large");
    chunks.push(chunk as Buffer);
  }
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw invalid("invalid JSON"); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw invalid(`${parsed.error.issues.length} field error(s)`);
  return parsed.data as z.output<S>;
}

async function staticFile(headers: Headers, res: ServerResponse, path: string, head: boolean, noStore: boolean) {
  const file = resolve(web, path);
  if (!file.startsWith(web + sep)) throw missing();
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw missing();
  res.writeHead(200, {...headers, "Content-Type": mime[extname(file)] ?? "application/octet-stream",
    "Content-Length": info.size, ...(noStore ? {"Cache-Control": "no-store"} : {})});
  if (head) { res.end(); return; }
  const stream = createReadStream(file);
  stream.once("error", () => res.destroy());
  res.once("close", () => stream.destroy());
  stream.pipe(res);
}

/** Per-request facts shared between the router, the error handler and the access log. */
interface RequestContext { id: string; route: string; uid?: string; role?: Role }

const requestId = (header: string | string[] | undefined) => {
  const value = Array.isArray(header) ? header[0] : header;
  return value && /^[A-Za-z0-9._-]{8,64}$/.test(value) ? value : newId("req");
};

/** A bounded label for metrics and logs: never the raw path, so ids cannot blow up the number of series. */
function routeLabel(path: string) {
  const [first, second] = path.split("/").slice(1);
  if (first === "healthz" || first === "readyz" || first === "metrics" || first === "static") return first;
  if (first === "config.json") return "config";
  if (pages.has(first)) return "page";
  if (first === "api") return apiGroups.has(second) ? `api/${second}` : "api/other";
  return "other";
}

function api(service: Service, headers: Headers) {
  const {cfg, sessions: {audit, kb, repo, permits}, metrics} = service;
  const clips: unknown = yaml(readFileSync(resolve(cfg.data_dir, "demo_clips.yaml"), "utf8"));
  const publicConfig = {auth: {
    firebase: cfg.firebase_project_id && cfg.firebase_web_api_key
      ? {apiKey: cfg.firebase_web_api_key, projectId: cfg.firebase_project_id} : null,
    shared_token: Boolean(cfg.shared_token),
  }};
  async function refresh(id?: string | null) {
    if (id) await service.lookup(id)?.refreshGate();
  }
  return async (req: IncomingMessage, res: ServerResponse, ctx: RequestContext) => {
    const url = requestUrl(req.url);
    if (!url) throw new ApiError(400, "BAD_MESSAGE", "invalid request target");
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    const [section, group, id, action] = parts;
    const method = req.method ?? "GET";
    const read = method === "GET" || method === "HEAD";
    ctx.route = routeLabel(url.pathname);
    if (read && parts.length === 1 && section === "healthz") return json(headers, res, {status: "ok"});
    if (read && parts.length === 1 && section === "readyz") {
      const ok = await service.health();
      const status = ok ? "ok" : service.draining ? "draining" : service.ready ? "unavailable" : "starting";
      return json(headers, res, {status}, ok ? 200 : 503);
    }
    if (read && parts.length === 1 && section === "config.json") return json(headers, res, publicConfig);
    if (read && section === "static" && group) return staticFile(headers, res, parts.slice(1).join("/"), method === "HEAD", false);
    if (read && req.url === "/") {
      res.writeHead(302, {...headers, Location: "/demo"});
      res.end();
      return;
    }
    if (read && parts.length === 1 && pages.has(section)) {
      return staticFile(headers, res, `${section}.html`, method === "HEAD", true);
    }
    if (section !== "api" && section !== "metrics") throw missing();

    const ip = rateKey(requestIp(req, cfg));
    if (section === "api") {
      const limiter = read ? service.apiReads : service.apiWrites;
      if (limiter.blocked(ip)) throw new ApiError(429, "RATE_LIMITED", "Too many requests. Wait a minute.");
      limiter.hit(ip);
    }
    const blocked = service.authFailures.blocked(ip);
    // Tokens are read from the Authorization header only: a URL ends up in history and proxy logs.
    const auth = await service.auth.authenticate(bearer(req.headers.authorization));
    // A locked-out address learns nothing about the shared token, but a verified sign-in still gets in.
    if (blocked && !(auth.ok && auth.principal.via === "firebase")) {
      throw new ApiError(429, "RATE_LIMITED", "Too many failed sign-ins. Wait a minute.");
    }
    if (!auth.ok) {
      if (auth.reason === "invalid") service.authFailures.hit(ip);
      metrics.inc("vaniops_auth_failures_total", "Rejected sign-ins and tokens.", {reason: auth.reason, channel: "http"});
      if (auth.reason === "no_role") throw new ApiError(403, "FORBIDDEN", "This account has no access yet. Ask an administrator to assign a role.");
      throw new ApiError(401, "BAD_TOKEN", "bad or missing token");
    }
    const principal: Principal = auth.principal;
    ctx.uid = principal.uid;
    ctx.role = principal.role;
    const need = (role: Role) => {
      if (allows(principal, role)) return;
      metrics.inc("vaniops_auth_failures_total", "Rejected sign-ins and tokens.", {reason: "forbidden", channel: "http"});
      throw new ApiError(403, "FORBIDDEN", hints.FORBIDDEN);
    };

    if (read && section === "metrics" && parts.length === 1) {
      need("admin");
      if (url.searchParams.get("format") === "prometheus" || req.headers.accept?.includes("text/plain")) {
        res.writeHead(200, {...headers, "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store"});
        res.end(method === "HEAD" ? undefined : metrics.render());
        return;
      }
      return json(headers, res, {counters: service.counters, gauges: {active_sessions: service.claimed.size,
        runtimes: service.runtimes.size, audit_dropped: audit.dropped, audit_pending: audit.pendingCount,
        kill_switch: service.caps.kill, startup_ms: round(service.startupMs, 1),
        live_breaker: service.breaker.state, draining: service.draining}});
    }
    if (section !== "api" || parts.length > 4) throw missing();
    if (id !== undefined && !ID_PATTERN.test(id)) throw invalid("invalid id");
    if (read && group === "whoami" && !id) {
      const {uid, role, name, via} = principal;
      // The caller's own address as the limits see it, so an operator can check TRUSTED_PROXY_HOPS behind a new proxy.
      return json(headers, res, {uid, role, name, via, client_ip: requestIp(req, cfg)});
    }
    if (read) {
      need("supervisor");
      if (group === "sessions" && !id) {
        const records = cfg.open_sandbox ? [] : await repo.listSessions(50);
        return json(headers, res, {sessions: records.map(({session_id, asset_id, started_at, ended_at, status, stage, demo}) =>
          ({session_id, asset_id, started_at, ended_at, status, stage, demo}))});
      }
      if (group === "sessions" && id && action === "events") {
        const after = Number(url.searchParams.get("after_seq") ?? "0");
        if (!Number.isSafeInteger(after)) throw invalid("after_seq must be an integer");
        const events = (await repo.listEvents(id, Math.max(after, 0), 500))
          .map(({seq, ts, type, data}) => ({seq, ts, type, data}));
        return json(headers, res, {events, last_seq: events.at(-1)?.seq ?? after});
      }
      if (group === "sessions" && id && !action) {
        const record = await repo.getSession(id);
        if (!record) throw sessionMissing();
        const rt = service.runtimes.get(id);
        const now = new Date();
        const gate = gateState(rt?.gate.challenges() ?? await repo.listChallenges(id),
          await permits.get(record.asset_id, id, now), now);
        return json(headers, res, {...record, gate, evidence_ids: rt ? [...rt.evidence.sentenceIds].sort() : record.evidence_ids,
          committed_wo: rt ? [...rt.committed].sort() : []});
      }
      if (group === "spares" && !id) return json(headers, res, {spares: (await repo.listSpares()).map(publicSpare)});
      if (group === "work-orders" && id && !action) {
        const order = await repo.getWorkOrder(id);
        if (!order) throw missing("no such work order");
        // Order numbers are sequential, so in the sandbox they must not lead to the session that made them.
        const {session_id: _session, idempotency_key: _key, ...anonymous} = order;
        return json(headers, res, cfg.open_sandbox ? anonymous : order);
      }
      if (group === "knowledge" && id === "sentences" && !action) {
        let wanted = splitCsv(url.searchParams.get("ids")).slice(0, 50);
        const sid = url.searchParams.get("session");
        if (sid !== null && !ID_PATTERN.test(sid)) throw invalid("invalid session");
        if (sid) {
          const allowed = service.runtimes.get(sid)?.evidence.sentenceIds ??
            new Set((await repo.getSession(sid))?.evidence_ids ?? []);
          wanted = wanted.filter((sentence) => allowed.has(sentence));
        }
        return json(headers, res, {sentences: wanted.flatMap((sentence) => kb.sentence(sentence) ?? [])});
      }
      if (group === "demo" && id === "clips" && !action) return json(headers, res, {clips});
      if (group === "demo" && id === "config" && !action) {
        const {poll_interval_ms, reset_min_interval_s, live_backend} = cfg;
        return json(headers, res, {poll_interval_ms, reset_min_interval_s, live_backend, sandbox: cfg.open_sandbox});
      }
      if (group === "flags" && !id) return json(headers, res, {flags: cfg.open_sandbox ? [] : await repo.listFlags()});
      if (group === "usage" && id === "today" && !action) return json(headers, res, await service.caps.today());
      if (group === "latency" && !id) {
        const sid = url.searchParams.get("session");
        if (sid !== null && sid !== "" && !ID_PATTERN.test(sid)) throw invalid("invalid session");
        return json(headers, res, service.latency.summary(cfg.open_sandbox ? sid || "none" : sid));
      }
    }
    if (method === "POST") {
      if (group === "permits" && !id) {
        need("supervisor");
        const data = await body(req, PermitIssueBody);
        const {asset_id, session_id, plant, ttl_hours} = data;
        // A signed-in supervisor is recorded by their own name; the typed name is only used with the shared token.
        const issued_by = principal.via === "firebase" ? principal.name : data.issued_by.trim();
        const loto_key_no = data.loto_key_no.trim();
        if (!issued_by || !loto_key_no) throw invalid("issued_by and loto_key_no are required");
        if (!kb.asset(asset_id)) throw missing("unknown asset");
        if (plant && (isPublicBuild(cfg) || cfg.open_sandbox)) throw new ApiError(403, "FORBIDDEN", "plant-scope permits are disabled on the public build");
        if (!plant && !session_id) throw invalid("session_id is required (per-session permit)");
        const selfApproval = () => {
          metrics.inc("vaniops_auth_failures_total", "Rejected sign-ins and tokens.", {reason: "self_approval", channel: "http"});
          return new ApiError(403, "SELF_APPROVAL", hints.SELF_APPROVAL);
        };
        if (session_id) {
          const record = await repo.getSession(session_id);
          if (!record || record.asset_id !== asset_id || (!plant && record.status === "ended")) throw sessionMissing();
          // Two-person rule: the person who opened the session cannot approve their own permit.
          if (!plant && principal.via === "firebase" && record.owner_uid === principal.uid) throw selfApproval();
        }
        if (plant && principal.via === "firebase") {
          // A plant-wide permit covers every session on the asset, so it needs an administrator, and not one who
          // has a session of their own open on that asset.
          need("admin");
          const mine = (await repo.listSessions(200)).some((row) => row.owner_uid === principal.uid &&
            row.asset_id === asset_id && row.status !== "ended");
          if (mine) throw selfApproval();
        }
        const scope = plant ? "plant" : session_id!;
        const permit = await permits.issue(asset_id, issued_by, loto_key_no, ttl_hours * 3_600_000, scope);
        try {
          await audit.critical(session_id ?? "admin", "permit.issued", {asset_id, scope, issued_by, loto_key_no,
            expires_at: permit.expires_at, by_uid: principal.uid, by_role: principal.role});
        } catch (error) {
          await permits.revoke(asset_id, "system", scope); // an approval nobody can audit does not stand
          throw error;
        }
        await refresh(session_id);
        return json(headers, res, permit);
      }
      if (group === "permits" && id && action === "revoke") {
        need("supervisor");
        const data = await body(req, PermitRevokeBody);
        const {session_id} = data;
        const by = principal.via === "firebase" ? principal.name : data.by.trim();
        if (!session_id && (isPublicBuild(cfg) || cfg.open_sandbox)) throw new ApiError(403, "FORBIDDEN", "plant-scope permits are disabled on the public build");
        if (session_id && !await repo.getSession(session_id)) throw sessionMissing();
        const scope = session_id ?? "plant";
        const permit = await permits.revoke(id, by, scope);
        if (!permit) throw missing("no permit for that asset and scope");
        audit.emit(session_id ?? "admin", "permit.revoked", {asset_id: id, scope, by, by_uid: principal.uid, by_role: principal.role});
        await refresh(session_id);
        return json(headers, res, permit);
      }
      if (group === "flags" && id && action === "ack") {
        need("supervisor");
        const flag = await repo.ackFlag(id);
        if (!flag) throw missing("no such flag");
        audit.emit(flag.session_id, "flag.acked", {flag_id: flag.flag_id, by_uid: principal.uid, by_role: principal.role});
        return json(headers, res, {flag});
      }
      if (group === "admin" && id === "kill" && !action) {
        need("admin");
        service.caps.kill = (await body(req, KillBody)).on;
        warn("[admin] kill switch changed", {on: service.caps.kill, by_uid: principal.uid});
        return json(headers, res, {kill_switch: service.caps.kill});
      }
      if (group === "admin" && id === "reset-demo" && !action) {
        need("admin");
        // Reset rewrites the stock ledger and revokes every permit: never on a deployment whose records are kept.
        if (!cfg.public_demo) throw new ApiError(403, "FORBIDDEN", "demo reset is disabled on this deployment");
        const {confirm, session_id} = await body(req, ResetDemoBody);
        if (!confirm) throw invalid("confirm must be true");
        const now = Date.now();
        const others = (await repo.listSessions(200)).some((record) => record.session_id !== session_id &&
          record.status === "live" && now - record.last_seen_at.getTime() <= 60_000);
        if (others) throw new ApiError(409, "ACTIVE_SESSIONS", "Another demo session is active; try again in a minute.");
        if (now - service.resetAt < cfg.reset_min_interval_s * 1000) {
          throw new ApiError(429, "RATE_LIMITED", "Reset was used recently; wait a minute.");
        }
        service.resetAt = now;
        const reset = {...await repo.resetDemo(kb.spares), permits_revoked: await permits.revokeAll()};
        await audit.critical(session_id ?? "admin", "demo.reset", {...reset, by_uid: principal.uid});
        await refresh(session_id);
        return json(headers, res, {reset});
      }
    }
    throw missing();
  };
}

export async function createGateway(cfg: Settings, options: ServiceOptions = {}) {
  setLogLevel(cfg.log_level);
  const service = new Service(cfg, options);
  const headers = securityHeaders(cfg);
  const route = api(service, headers);
  const redact = splitCsv(cfg.log_redact_query_keys);

  /** One access-log line and one set of metrics per request, written when the response is done. */
  function finished(req: IncomingMessage, res: ServerResponse, ctx: RequestContext, started: number) {
    try { record(req, res, ctx, started); }
    catch { /* a logging problem must never take the process down */ }
  }

  function record(req: IncomingMessage, res: ServerResponse, ctx: RequestContext, started: number) {
    const ms = performance.now() - started;
    const status = res.statusCode;
    service.metrics.inc("vaniops_http_requests_total", "HTTP requests.", {method: req.method ?? "GET", route: ctx.route, status: String(status)});
    service.metrics.observe("vaniops_http_request_duration_seconds", "HTTP request duration.", ms / 1000, {route: ctx.route});
    const trace = /^([0-9a-f]{32})/i.exec(String(req.headers["x-cloud-trace-context"] ?? ""))?.[1];
    const entry = {request_id: ctx.id, method: req.method, path: redactUrl(req.url ?? "/", redact), status, ms: round(ms, 1),
      route: ctx.route, uid: ctx.uid, role: ctx.role,
      ...(trace && cfg.google_cloud_project ? {trace: `projects/${cfg.google_cloud_project}/traces/${trace}`} : {})};
    // A 503 from the readiness probe is expected while starting or draining, so it is a warning, not an error.
    if (status === 503 && ctx.route === "readyz") warn("[http] request", entry);
    else if (status >= 500) logError("[http] request", entry);
    else (quietRoutes.has(ctx.route) ? debug : info)("[http] request", entry);
  }

  const server = createServer((req, res) => {
    const started = performance.now();
    const ctx: RequestContext = {id: requestId(req.headers["x-request-id"]), route: "other"};
    res.setHeader("X-Request-Id", ctx.id);
    res.once("close", () => finished(req, res, ctx, started));
    void route(req, res, ctx).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof ApiError) {
        json(headers, res, {error: {code: error.code, message: error.message, request_id: ctx.id}}, error.status);
      } else if (error instanceof URIError) {
        json(headers, res, {error: {code: "BAD_MESSAGE", message: "invalid path", request_id: ctx.id}}, 400);
      } else {
        logError("[http] request failed", {request_id: ctx.id, ...describeError(error)});
        json(headers, res, {error: {code: "INTERNAL_ERROR", message: "request failed", request_id: ctx.id}}, 500);
      }
    });
  });
  // A slow or stalled client cannot hold a connection open indefinitely. WebSocket upgrades are not affected.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  const sockets = new WebSocketServer({noServer: true, perMessageDeflate: false, maxPayload: Math.max(cfg.max_ws_frame_bytes, 16_384)});

  server.on("upgrade", (req, socket, head) => {
    // Node stops listening for socket errors once it hands the socket over; a reset must not crash the process.
    socket.on("error", () => {});
    const refuse = (status: string, reason: string) => {
      service.metrics.inc("vaniops_ws_upgrades_total", "WebSocket upgrade requests.", {result: reason});
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };
    if ((req.url ?? "").split("?")[0] !== "/ws/voice") return refuse("404 Not Found", "not_found");
    if (service.draining) return refuse("503 Service Unavailable\r\nRetry-After: 1", "draining");
    if (service.connections.size >= service.maxConnections) return refuse("503 Service Unavailable\r\nRetry-After: 5", "at_capacity");
    const origin = req.headers.origin;
    if (origin !== undefined && !splitCsv(cfg.allowed_origins).includes(origin)) return refuse("403 Forbidden", "bad_origin");
    sockets.handleUpgrade(req, socket, head, (ws) => {
      service.metrics.inc("vaniops_ws_upgrades_total", "WebSocket upgrade requests.", {result: "ok"});
      const ip = requestIp(req, cfg);
      new Voice(ws, service, ip, bearer(req.headers.authorization));
    });
  });
  await service.start();
  info("[startup] ready", {env: cfg.env, repo: cfg.repo_backend, live: cfg.live_backend, auth_firebase: service.auth.firebase,
    auth_shared_token: Boolean(cfg.shared_token), startup_ms: round(service.startupMs, 1)});
  return {
    server, service,
    listen: (port = cfg.port, host = listenHost(cfg)) => new Promise<number>((accept, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        const address = server.address();
        accept(typeof address === "object" && address ? address.port : port);
      });
    }),
    close: async () => {
      const closed = new Promise<void>((accept) => server.close(() => accept()));
      await service.stop();
      await new Promise<void>((accept) => sockets.close(() => accept()));
      // Sessions are drained. Browsers keep idle and speculative connections open that never send a request;
      // without this, close() would wait for Node's header timeout (60 s) and outlast a Cloud Run SIGTERM grace.
      server.closeAllConnections();
      await closed;
    },
  };
}
