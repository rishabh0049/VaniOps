import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Authenticator } from "../../src/vaniops/node/auth.js";
import { settings, type Settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";
import { FakeLive, type Live, type Scenario } from "../../src/vaniops/node/live.js";
import type { TurnMode } from "../../src/vaniops/node/protocol.js";
import type { MemoryRepository } from "../../src/vaniops/node/repository.js";

export const TOKEN = "test-shared-token";
export const ORIGIN = "http://localhost:8080";
export const SCENARIO_PATH = "tests/fixtures/scenarios/guarded_flow.json";
export const S1_TEXT = "Housing se grinding aa rahi hai, next step kya hai?";
export const FAULT = "Grinding noise from DRV-07 drive-end bearing housing";

export type Msg = {type: string; [key: string]: any}; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const scenario = (): Scenario => JSON.parse(readFileSync(SCENARIO_PATH, "utf8")) as Scenario;

/** FakeLive that records what the gateway did to it . */
export class RecordingLive extends FakeLive {
  closed = false;
  activityLog: boolean[] = [];
  override activity(start: boolean) { this.activityLog.push(start); super.activity(start); }
  override close() { this.closed = true; super.close(); }
}

export interface GatewayOptions {
  env?: NodeJS.ProcessEnv;
  scenario?: () => Scenario;
  /** Replace the Live backend entirely (used by the ADK Live tests). */
  factory?: (cfg: Settings, asset: string, mode: TurnMode, resume?: string) => Live;
  /** Replace the authenticator (for example with one that trusts a local test key). */
  auth?: (cfg: Settings) => Authenticator;
}

export async function gateway(t: TestContext, options: GatewayOptions = {}) {
  const sample = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory", SHARED_TOKEN: TOKEN,
    FAKE_TIME_SCALE: "0", AUDIT_FLUSH_MS: "50", REPLY_QUIET_MS: "60", REPLY_WAIT_MAX_MS: "1500",
    MAX_SESSION_SECONDS: "120", PRICING_FILE: "tests/fixtures/pricing_fixture.yaml",
    ...options.env}, "tests/node/nonexistent.env");
  const backends: RecordingLive[] = [];
  const app = await createGateway(sample, {...(options.auth ? {auth: options.auth(sample)} : {}),
    liveFactory: (asset, mode, resume) => {
      if (options.factory) return options.factory(sample, asset, mode, resume);
      const live = new RecordingLive((options.scenario ?? scenario)(), sample.fake_time_scale);
      backends.push(live);
      return live;
    }});
  const port = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const cfg: Settings = app.service.cfg;
  // The origin allow-list is read per upgrade; extend it with the ephemeral port .
  (cfg as {allowed_origins: string}).allowed_origins += `,http://127.0.0.1:${port}`;
  const base = `http://127.0.0.1:${port}`;
  const repo = app.service.sessions.repo as MemoryRepository;

  async function http(path: string, init: {token?: string | null; method?: string; body?: unknown; query?: Record<string, string>} = {}) {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const token = init.token === undefined ? TOKEN : init.token;
    const response = await fetch(url, {method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      signal: AbortSignal.timeout(10_000),
      headers: {...(token ? {Authorization: `Bearer ${token}`} : {}),
        ...(init.body !== undefined ? {"Content-Type": "application/json"} : {})},
      ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {})});
    const text = await response.text();
    let json: Json = {};
    try { json = JSON.parse(text) as Json; } catch { /* not JSON */ }
    return {status: response.status, json, text, headers: response.headers};
  }

  async function connect(origin: string | undefined = ORIGIN, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice`, {origin, headers, handshakeTimeout: 5000});
    const client = new Client(ws);
    t.after(() => { ws.terminate(); });
    await client.opened;
    return client;
  }

  async function events(sessionId: string): Promise<Json[]> {
    await app.service.sessions.audit.flush();
    const response = await http(`/api/sessions/${sessionId}/events`, {query: {after_seq: "0"}});
    assert.equal(response.status, 200);
    return response.json.events as Json[];
  }

  async function permit(sessionId: string) {
    const response = await http("/api/permits", {body: {asset_id: "DRV-07", issued_by: "Sam", loto_key_no: "K-42", session_id: sessionId}});
    assert.equal(response.status, 200, response.text);
    return response.json;
  }

  /** Spares as [on_hand, reserved] plus the number of work orders. */
  async function snapshot() {
    const spares: Record<string, [number, number]> = {};
    for (const s of await repo.listSpares()) spares[s.part_code] = [s.on_hand, s.reserved];
    const orders = (repo as unknown as {orders: Map<string, unknown>}).orders;
    return {spares, work_orders: [...orders.values()]};
  }

  async function throughS3() {
    const c = await connect();
    const ready = await c.start();
    const sid = String(ready.session_id);
    await c.say(S1_TEXT);
    await c.say("haan");
    await c.say("6205-2RS reserve kar do");
    return {c, sid};
  }

  async function throughS4() {
    const {c, sid} = await throughS3();
    await permit(sid);
    await c.say("permit issue ho gaya");
    const msgs = await c.say("haan");
    const wo = msgs.filter((m) => m.type === "transcript" && String(m.text).includes("WO-"));
    assert.ok(wo.length, JSON.stringify(msgs.map((m) => m.type)));
    const woNo = String(wo[0].text).replaceAll(".", " ").split(/\s+/).find((w) => w.startsWith("WO-"))!;
    return {c, sid, woNo};
  }

  return {app, cfg, base, port, repo, backends, http, connect, events, permit, snapshot, throughS3, throughS4};
}
export type Harness = Awaited<ReturnType<typeof gateway>>;

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
export const sleep = later;

/** Ordered websocket client: `until` consumes messages in arrival order. */
export class Client {
  msgs: Msg[] = [];
  order: string[] = [];
  audioFrames = 0;
  closeCode: number | undefined;
  closed = false;
  readonly opened: Promise<void>;
  private cursor = 0;
  private readonly wakers = new Set<() => void>();

  constructor(readonly ws: WebSocket) {
    this.opened = new Promise((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    ws.on("error", () => {});
    ws.on("message", (data, binary) => {
      if (binary) {
        this.audioFrames++;
        if (this.order.at(-1) !== "audio") this.order.push("audio");
      } else {
        const obj = JSON.parse(data.toString()) as Msg;
        this.msgs.push(obj);
        this.order.push(obj.type);
      }
      this.wake();
    });
    ws.on("close", (code) => { this.closed = true; this.closeCode = code; this.wake(); });
  }

  private wake() { for (const w of [...this.wakers]) w(); }

  send(obj: Json) { this.ws.send(JSON.stringify(obj)); }
  raw(data: Buffer | string) { this.ws.send(data); }

  until(pred: (m: Msg) => boolean, ms = 8000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { done(); reject(new Error(`no matching message; last types: ${this.order.slice(-12).join(",")}`)); }, ms);
      const check = () => {
        while (this.cursor < this.msgs.length) {
          const m = this.msgs[this.cursor++];
          if (pred(m)) { done(); resolve(m); return; }
        }
        if (this.closed) { done(); reject(new Error(`socket closed; last types: ${this.order.slice(-12).join(",")}`)); }
      };
      const done = () => { clearTimeout(timer); this.wakers.delete(check); };
      this.wakers.add(check);
      check();
    });
  }
  untilType(type: string, ms = 8000) { return this.until((m) => m.type === type, ms); }

  waitClosed(ms = 3000): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      if (this.closed) { resolve(this.closeCode); return; }
      const timer = setTimeout(() => { this.wakers.delete(check); reject(new Error("socket did not close")); }, ms);
      const check = () => { if (this.closed) { clearTimeout(timer); this.wakers.delete(check); resolve(this.closeCode); } };
      this.wakers.add(check);
    });
  }

  async start(asset = "DRV-07", token: string | null = TOKEN, extra: Json = {}): Promise<Msg> {
    this.send({type: "session.start", asset_id: asset, token, demo: true, ...extra});
    const ready = await this.until((m) => m.type === "session.ready" || m.type === "error");
    if (ready.type === "session.ready") await this.untilType("turn.complete"); // greeting turn
    return ready;
  }

  async say(text: string): Promise<Msg[]> {
    const mark = this.msgs.length;
    this.send({type: "text.send", text});
    await this.untilType("turn.complete");
    return this.msgs.slice(mark);
  }

  of(type: string) { return this.msgs.filter((m) => m.type === type); }
}

export function results(events: Json[], name: string) {
  return events.filter((e) => e.type === "tool.result" && e.data.name === name).map((e) => e.data as Json);
}
