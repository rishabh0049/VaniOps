import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const environmentBoolean = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  switch (value.toLowerCase()) {
    case "1": case "true": case "on": case "t": case "y": case "yes": return true;
    case "0": case "false": case "off": case "f": case "n": case "no": return false;
    default: return value;
  }
}, z.boolean());

const settingsSchema = z.object({
  live_model: z.string().default("gemini-3.8-live"),
  google_genai_use_enterprise: environmentBoolean.default(false),
  google_api_key: z.string().nullable().default(null),
  google_cloud_project: z.string().nullable().default(null),
  google_cloud_location: z.string().default("us-central1"),
  firestore_database: z.string().default("(default)"),
  embedding_model: z.string().default("gemini-embedding-001"),
  live_backend: z.enum(["adk", "fake", "genai"]).default("adk"),
  fake_scenario: z.string().default("tests/fixtures/scenarios/guarded_flow.json"),
  fake_time_scale: z.coerce.number().default(1.0),
  repo_backend: z.enum(["memory", "firestore"]).default("memory"),
  retriever: z.enum(["bm25", "cascade", "hybrid"]).default("cascade"),
  data_dir: z.string().default("data"),
  turn_mode: z.enum(["auto", "hybrid", "ptt"]).default("auto"),
  vad_start_sensitivity: z.enum(["HIGH", "LOW"]).nullable().default(null),
  vad_end_sensitivity: z.enum(["HIGH", "LOW"]).nullable().default(null),
  vad_prefix_padding_ms: z.coerce.number().int().nullable().default(null),
  vad_silence_ms: z.coerce.number().int().nullable().default(null),
  explicit_vad_signal: environmentBoolean.default(true),
  hybrid_end_ms: z.coerce.number().int().default(400),
  ptt_preroll_ms: z.coerce.number().int().default(250),
  ptt_postroll_ms: z.coerce.number().int().default(150),
  audio_frame_ms: z.coerce.number().int().default(20),
  player_prebuffer_ms: z.coerce.number().int().default(60),
  live_language_code: z.string().nullable().default(null),
  live_voice: z.string().default("Despina"),
  transcription_languages: z.string().nullable().default("hi-IN,en-IN"),
  dossier_preload: environmentBoolean.default(false),
  prepare_session: environmentBoolean.default(true),
  barge_local_pause: environmentBoolean.default(false),
  grounding_monitor: environmentBoolean.default(true),
  compression_trigger_tokens: z.coerce.number().int().default(10000),
  compression_target_tokens: z.coerce.number().int().default(4000),
  isolation_policy: z.enum(["spoken", "permit", "both"]).default("both"),
  challenge_ttl_s: z.coerce.number().int().default(45),
  reply_max_words: z.coerce.number().int().default(15),
  reply_quiet_ms: z.coerce.number().int().default(400),
  reply_wait_max_ms: z.coerce.number().int().default(2500),
  gate_require_question_check: environmentBoolean.default(true),
  firestore_read_timeout_ms: z.coerce.number().int().default(800),
  firestore_txn_timeout_ms: z.coerce.number().int().default(2000),
  embed_timeout_ms: z.coerce.number().int().default(400),
  live_connect_timeout_ms: z.coerce.number().int().default(5000),
  live_connect_attempts: z.coerce.number().int().min(1).max(5).default(2),
  live_retry_base_ms: z.coerce.number().int().min(0).default(250),
  live_breaker_threshold: z.coerce.number().int().min(1).default(5),
  live_breaker_cooldown_ms: z.coerce.number().int().min(1000).default(30_000),
  shutdown_deadline_ms: z.coerce.number().int().min(500).default(8000),
  health_cache_ms: z.coerce.number().int().min(0).default(5000),
  audit_flush_ms: z.coerce.number().int().default(250),
  audit_queue_max: z.coerce.number().int().default(2000),
  env: z.enum(["dev", "prod", "test"]).default("dev"),
  port: z.coerce.number().int().default(8080),
  // One shared token with administrator access, for demos and local testing. Prefer sign-in for anything real.
  shared_token: z.string().nullable().default(null),
  // Address to listen on. Empty means every interface when a sign-in method is set up, otherwise this machine only.
  host: z.string().nullable().default(null),
  // A public try-it-out deployment with no sign-in: every visitor may run the flow and play supervisor for their own
  // session. Only allowed with the scripted model and the in-memory store, so there is nothing to spend or to keep.
  open_sandbox: environmentBoolean.default(false),
  // Set by Render to the service's public address; used as the allowed origin when none is configured.
  render_external_url: z.string().nullable().default(null),
  // Firebase Authentication (Identity Platform). When the project id is set, Firebase ID tokens are accepted and
  // roles come from the "role" custom claim. The web API key is public by design; it only lets the login page sign in.
  firebase_project_id: z.string().nullable().default(null),
  firebase_web_api_key: z.string().nullable().default(null),
  firebase_jwks_url: z.string().default("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
  // How many reverse proxies sit in front of the gateway. Cloud Run is 1: its frontend appends the real client address.
  trusted_proxy_hops: z.coerce.number().int().min(0).max(5).default(0),
  // A header the platform's edge sets to the real client address and overwrites if a client sends it, such as
  // cf-connecting-ip behind Cloudflare. It takes the place of counting proxy hops. Never set it without such an edge.
  client_ip_header: z.string().nullable().default(null),
  allowed_origins: z.string().default("http://localhost:8080,http://127.0.0.1:8080"),
  max_session_seconds: z.coerce.number().int().default(600),
  // API requests from one client address, per instance. The read limit leaves room for two polling dashboards.
  max_api_reads_per_minute: z.coerce.number().int().positive().default(1200),
  max_api_writes_per_minute: z.coerce.number().int().positive().default(30),
  max_concurrent_sessions: z.coerce.number().int().default(5),
  max_sessions_per_hour: z.coerce.number().int().default(30),
  max_sessions_per_ip_per_hour: z.coerce.number().int().default(10),
  daily_max_spend_usd: z.coerce.number().nullable().default(null),
  daily_max_audio_minutes: z.coerce.number().nullable().default(null),
  kill_switch: environmentBoolean.default(false),
  poll_interval_ms: z.coerce.number().int().default(1000),
  max_ws_frame_bytes: z.coerce.number().int().default(4096),
  // Microphone audio a socket may send ahead of real time, in seconds, to cover a network stall. Faster is dropped,
  // because the model bills by the audio it is sent.
  audio_burst_s: z.coerce.number().min(1).default(10),
  // How often each socket is pinged. One missed pong and the connection is closed, so a dead phone frees its session.
  ws_ping_interval_s: z.coerce.number().int().min(1).default(10),
  // Open voice sockets per instance, signed in or not. 0 means MAX_CONCURRENT_SESSIONS + 20, matching the Cloud Run
  // concurrency Terraform sets, so idle sockets can never use up the room that real sessions need.
  max_connections: z.coerce.number().int().min(0).default(0),
  // Failed sign-ins allowed from one address per minute, per instance.
  max_auth_failures_per_minute: z.coerce.number().int().min(1).default(30),
  ws_auth_timeout_ms: z.coerce.number().int().min(1000).default(10_000),
  ws_idle_timeout_s: z.coerce.number().int().min(1).default(600),
  // Public sandbox behaviour in production: every session is a demo session (its orders are voided when it ends)
  // and plant-wide permits are refused. Set false for a deployment whose orders must be kept.
  public_demo: environmentBoolean.default(true),
  demo_auto_release: environmentBoolean.default(true),
  demo_sweep_stale_s: z.coerce.number().int().default(600),
  // How often an instance looks for abandoned sessions to release. The sweep runs in the background, never at session start.
  sweep_interval_s: z.coerce.number().int().min(0).default(30),
  reset_min_interval_s: z.coerce.number().int().default(60),
  seed_allowed_projects: z.string().default(""),
  pricing_file: z.string().default("data/config/pricing.yaml"),
  fx_inr_per_usd: z.coerce.number().nullable().default(null),
  fx_date: z.string().nullable().default(null),
  log_level: z.string().default("INFO"),
  log_redact_query_keys: z.string().default("token"),
});
export type Settings = z.infer<typeof settingsSchema>;

export function settings(env: NodeJS.ProcessEnv = process.env, file = ".env"): Settings {
  let inputs: NodeJS.ProcessEnv = {};
  try {
    inputs = parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const merged = { ...inputs, ...env };
  const parsed = Object.fromEntries(Object.entries(merged)
    .filter(([, value]) => value !== "" && value !== undefined)
    .map(([key, value]) => [key.toLowerCase(), value]));
  const cfg = settingsSchema.parse(parsed);
  // Tests stay quiet unless a level is asked for; everything else defaults to INFO.
  if (cfg.env === "test" && parsed.log_level === undefined) cfg.log_level = "WARNING";
  if (parsed.allowed_origins === undefined && cfg.render_external_url) cfg.allowed_origins = cfg.render_external_url;
  if (cfg.open_sandbox && (cfg.live_backend !== "fake" || cfg.repo_backend !== "memory" || cfg.shared_token || cfg.firebase_project_id)) {
    throw new Error("OPEN_SANDBOX needs LIVE_BACKEND=fake, REPO_BACKEND=memory and no sign-in settings");
  }
  if (cfg.env === "prod") {
    if (!cfg.shared_token && !cfg.firebase_project_id) {
      throw new Error("SHARED_TOKEN or FIREBASE_PROJECT_ID is required in production");
    }
    if (cfg.shared_token && cfg.shared_token.length < 24) throw new Error("SHARED_TOKEN must be at least 24 characters in production");
    const origins = splitCsv(cfg.allowed_origins);
    if (!origins.length || origins.some((origin) => !/^https:\/\/[^/\s]+$/.test(origin))) {
      throw new Error("ALLOWED_ORIGINS must list only https origins (no path, no trailing slash) in production");
    }
    if (cfg.daily_max_audio_minutes === null || cfg.daily_max_spend_usd === null) {
      throw new Error("Both production usage caps are required");
    }
    if (cfg.isolation_policy !== "both" || cfg.repo_backend === "memory" || cfg.live_backend === "fake") {
      throw new Error("Production requires all three keys, Firestore, and Gemini Live");
    }
    if (Object.values(pricingRates(cfg)).some((rate) => rate === null)) {
      throw new Error("Production requires a complete pricing file");
    }
  }
  return cfg;
}

/** With no sign-in configured anyone who can connect is an administrator, so listen on this machine only. */
export const listenHost = (cfg: Settings) =>
  cfg.host ?? (cfg.env === "prod" || cfg.open_sandbox || cfg.shared_token || cfg.firebase_project_id ? "0.0.0.0" : "127.0.0.1");

/** True for a production deployment that is a public sandbox, the default. */
export const isPublicBuild = (cfg: Settings) => cfg.env === "prod" && cfg.public_demo;

/**
 * Whether a new session is a demo session, whose orders are voided when it ends. A client must not be able to have
 * kept work orders thrown away: with PUBLIC_DEMO=false nothing is a demo, and the public sandbox is always one.
 */
export const demoSession = (cfg: Settings, asked: boolean) => cfg.public_demo && (cfg.env === "prod" || cfg.open_sandbox || asked);

export const splitCsv = (value: string | null) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

export function pricingRates(cfg: Settings) {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(cfg.pricing_file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const rate = z.number().nullable().default(null);
  const pricing = z.object({audio_in: rate, audio_out: rate, text_in: rate, text_out: rate});
  return pricing.parse((parsed as {per_million_tokens?: unknown} | undefined)?.per_million_tokens ?? {});
}
