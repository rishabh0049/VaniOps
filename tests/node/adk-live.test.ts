import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LiveServerMessage, MediaModality, Modality, StartSensitivity, type GoogleGenAI, type LiveConnectParameters, type Session } from "@google/genai";
import { AdkLive } from "../../src/vaniops/node/adk-live.js";
import { settings } from "../../src/vaniops/node/config.js";
import { liveConfig, type LiveEvent } from "../../src/vaniops/node/live.js";
import type { Runtime } from "../../src/vaniops/node/session-runtime.js";
import { gateway, S1_TEXT, sleep, type Json } from "./gateway-harness.js";

const cfg = (env: NodeJS.ProcessEnv = {}) => settings({ENV: "test", GOOGLE_API_KEY: "simulated-provider", LIVE_BACKEND: "adk",
  REPO_BACKEND: "memory", REPLY_QUIET_MS: "10", ...env}, "tests/node/nonexistent.env");

// ---- RunConfig rules (EX-20 offline part)
test("live config never sets forbidden fields and PTT disables VAD", () => {
  const s = cfg({VAD_START_SENSITIVITY: "LOW", VAD_SILENCE_MS: "500", LIVE_LANGUAGE_CODE: "hi-IN"});
  const vocab = Array.from({length: 150}, () => "6205-2RS");
  const auto = liveConfig(s, "auto", "example", vocab);
  for (const key of ["proactivity", "enableAffectiveDialog", "thinkingConfig"]) assert.equal(Object.hasOwn(auto, key), false, key);
  assert.deepEqual(auto.responseModalities, [Modality.AUDIO]);
  const aad = auto.realtimeInputConfig?.automaticActivityDetection;
  assert.equal(aad?.disabled, undefined);
  assert.equal(aad?.startOfSpeechSensitivity, StartSensitivity.START_SENSITIVITY_LOW);
  assert.equal(aad?.silenceDurationMs, 500);
  assert.equal(auto.inputAudioTranscription?.customVocabulary?.length, 100);
  assert.deepEqual(auto.inputAudioTranscription?.languageCodes, ["hi-IN", "en-IN"]);
  assert.ok(auto.sessionResumption);
  assert.ok(auto.contextWindowCompression);
  // Gemini Developer API rejects explicitVadSignal; only Agent Platform accepts it.
  assert.equal(auto.explicitVadSignal, undefined);
  const enterprise = liveConfig(cfg({GOOGLE_GENAI_USE_ENTERPRISE: "TRUE", GOOGLE_CLOUD_PROJECT: "demo-project"}), "auto", "example", []);
  assert.equal(enterprise.explicitVadSignal, true);
  assert.equal(auto.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName, "Despina");
  const ptt = liveConfig(s, "ptt", "example", []);
  assert.equal(ptt.realtimeInputConfig?.automaticActivityDetection?.disabled, true);
  assert.equal(ptt.inputAudioTranscription?.customVocabulary, undefined);
});

// ---- scripted provider standing in for Gemini Live (no network)
interface Sent {audio: number; activity: string[]; texts: string[]; tools: Array<{id: string; name: string; response: Json}>; closed: boolean}

class Provider {
  setup?: LiveConnectParameters;
  readonly sent: Sent = {audio: 0, activity: [], texts: [], tools: [], closed: false};
  onText: (text: string) => void = () => {};
  onTool: (id: string, name: string, data: Json) => void = () => {};
  hold = false; // withhold setupComplete (handshake test)
  fail = false;
  private releaseSetup = () => {};
  private readonly connection = {
    sendRealtimeInput: (data: {audio?: object; audioStreamEnd?: boolean; activityStart?: object; activityEnd?: object; text?: string}) => {
      if (data.audio) this.sent.audio++;
      if (data.audioStreamEnd) this.sent.activity.push("stream_end");
      if (data.activityStart) this.sent.activity.push("start");
      if (data.activityEnd) this.sent.activity.push("end");
      if (data.text) { this.sent.texts.push(data.text); this.onText(data.text); }
    },
    sendClientContent: (data: {turns: Array<{parts: Array<{text?: string}>}>}) => {
      for (const t of data.turns) for (const part of t.parts) if (part.text) { this.sent.texts.push(part.text); this.onText(part.text); }
    },
    sendToolResponse: (data: {functionResponses: Array<{id: string; name: string; response: Json}>}) => {
      for (const r of data.functionResponses) { this.sent.tools.push(r); this.onTool(r.id, r.name, r.response); }
    },
    close: () => { this.sent.closed = true; this.setup?.callbacks.onclose?.({code: 1000} as CloseEvent); },
  };
  readonly sdk = {live: {connect: async (parameters: LiveConnectParameters) => {
    if (this.fail) throw new Error("connect refused");
    this.setup = parameters;
    if (this.hold) this.releaseSetup = () => this.receive({setupComplete: {sessionId: "scripted"}});
    else this.receive({setupComplete: {sessionId: "scripted"}});
    return this.connection as unknown as Session;
  }}} as Pick<GoogleGenAI, "live">;
  release() { this.releaseSetup(); }
  receive(data: Partial<LiveServerMessage>) { this.setup?.callbacks.onmessage(Object.assign(new LiveServerMessage(), data)); }
  speak(text: string) {
    this.receive({serverContent: {outputTranscription: {text}, modelTurn: {role: "model", parts: [{inlineData: {
      mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64")}}]}}});
    this.receive({serverContent: {turnComplete: true}});
  }
  call(id: string, name: string, args: Json) { this.receive({toolCall: {functionCalls: [{id, name, args}]}}); }
}

const dummyRuntime = {call: async () => ({success: true, code: "OK", message: "", data: {}})} as unknown as Runtime;
async function until(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < end, "condition not met in time"); await sleep(10); }
}

// ---- event mapping + queue usage
test("AdkLive maps Live messages to gateway events", async (t: TestContext) => {
  const p = new Provider();
  const live = new AdkLive(cfg(), "auto", "instr", [], undefined, p.sdk);
  t.after(() => live.close());
  const got: LiveEvent[] = [];
  await live.open();
  live.start(dummyRuntime, (e) => got.push(e));
  p.receive({serverContent: {modelTurn: {role: "model", parts: [{inlineData: {mimeType: "audio/pcm;rate=24000", data: Buffer.from([1, 2]).toString("base64")}}]}}});
  p.receive({serverContent: {inputTranscription: {text: "haan", finished: true}}});
  p.receive({serverContent: {outputTranscription: {text: "ji", finished: false}}});
  p.receive({voiceActivity: {voiceActivityType: "ACTIVITY_END"}} as Partial<LiveServerMessage>);
  p.receive({serverContent: {interrupted: true}});
  p.receive({usageMetadata: {promptTokensDetails: [{modality: MediaModality.AUDIO, tokenCount: 40}, {modality: MediaModality.TEXT, tokenCount: 900}],
    responseTokensDetails: [{modality: MediaModality.AUDIO, tokenCount: 75}], totalTokenCount: 1015}});
  p.receive({serverContent: {turnComplete: true}});
  p.receive({goAway: {timeLeft: "59s"}});
  await until(() => got.some((e) => e.type === "go_away") && got.some((e) => e.type === "turn_complete"));
  const audio = got.find((e) => e.type === "audio");
  assert.deepEqual(audio && {...audio, bytes: [...(audio as {bytes: Buffer}).bytes]}, {type: "audio", bytes: [1, 2], rate: 24000});
  assert.deepEqual(got.find((e) => e.type === "input"), {type: "input", text: "haan", final: true});
  assert.deepEqual(got.find((e) => e.type === "output"), {type: "output", text: "ji", final: false});
  assert.ok(got.some((e) => e.type === "vad_end"));
  assert.ok(got.some((e) => e.type === "interrupted"));
  const usage = got.find((e) => e.type === "usage");
  assert.deepEqual(usage && "usage" in usage ? usage.usage : null,
    {prompt_audio: 40, prompt_text: 900, response_audio: 75, response_text: 0, cached: 0, total: 1015});
  assert.ok(got.some((e) => e.type === "turn_complete"));
  assert.deepEqual(got.find((e) => e.type === "go_away"), {type: "go_away", seconds: 59});
});

test("AdkLive queue usage: audio, activity, PTT stream-end suppression, text and close", async (t: TestContext) => {
  const p = new Provider();
  const live = new AdkLive(cfg(), "ptt", "instr", [], undefined, p.sdk);
  assert.equal(live.name, "adk");
  assert.equal(live.region, "global");
  const got: LiveEvent[] = [];
  await live.open();
  live.start(dummyRuntime, (e) => got.push(e));
  live.audio(Buffer.alloc(640));
  live.activity(true);
  live.activity(false);
  live.streamEnd(); // ptt: suppressed
  live.text("session started");
  p.receive({serverContent: {turnComplete: true}});
  await until(() => p.sent.activity.length >= 2 && p.sent.texts.length >= 1 && p.sent.audio >= 1);
  assert.deepEqual(p.sent.activity, ["start", "end"]);
  assert.deepEqual(p.sent.texts, ["session started"]);
  live.close();
  live.close();
  await until(() => p.sent.closed);
  assert.ok(!got.some((e) => e.type === "closed")); // an intentional close is not reported as a loss
});

test("AdkLive connect failure rejects open", async () => {
  const p = new Provider();
  p.fail = true;
  const live = new AdkLive(cfg(), "auto", "instr", [], undefined, p.sdk);
  await assert.rejects(live.open(), /ADK Live connection failed/);
  live.streamEnd(); // auto mode with a dead queue must not throw
  live.close();
});

// ---- the real ADK live flow behind the real gateway
test("real ADK Live flow: S1 diagnose, then acknowledgement through the gateway", async (t: TestContext) => {
  const p = new Provider();
  let challenge = "";
  p.onText = (text) => {
    if (text === "session started") p.speak("Namaste, batao kya dikkat hai?");
    else if (text === S1_TEXT) p.call("c1", "diagnose", {query: "bearing grinding noise housing"});
    else if (text === "haan") p.call("c3", "resolve_confirmation", {challenge_id: challenge});
  };
  p.onTool = (id, _name, data) => {
    if (id === "c1") p.call("c2", "request_confirmation", {kind: "isolation_ack"});
    else if (id === "c2") { challenge = String(data.data.challenge_id); p.speak(String(data.data.say_hint)); }
    else if (id === "c3") p.speak("Theek hai, note kar liya. Permit abhi nahi hai.");
  };
  const gw = await gateway(t, {env: {LIVE_BACKEND: "adk", GOOGLE_API_KEY: "simulated-provider"},
    factory: (c, _asset, mode, resume) => new AdkLive(c, mode, "D R V zero seven fictional prompt", ["6205-2RS"], resume, p.sdk)});
  const c = await gw.connect();
  const ready = await c.start();
  assert.equal(ready.type, "session.ready");
  assert.equal(ready.backend, "adk");
  const sid = String(ready.session_id);
  await c.say(S1_TEXT);
  await c.say("haan");
  await until(() => p.sent.tools.length >= 3);
  const [diagnose, , resolved] = p.sent.tools;
  assert.equal(diagnose.response.success, true);
  assert.ok(diagnose.response.data.tickets);
  assert.equal(resolved.response.data.status, "affirmed");
  assert.deepEqual(resolved.response.data.permit, {active: false});
  assert.ok(gw.app.service.runtimes.get(sid)!.evidence.sentenceIds.has("BRP-001:S3.1"));
  // The system instruction and tool declarations carried to the provider.
  assert.match(JSON.stringify(p.setup?.config?.systemInstruction), /D R V zero seven/);
  const decls = ((p.setup?.config?.tools ?? []) as Array<{functionDeclarations?: Array<{behavior?: string}>}>).flatMap((tool) => tool.functionDeclarations ?? []);
  assert.equal(decls.length, 9);
  assert.ok(decls.every((d) => d.behavior !== undefined));
  assert.equal(c.of("gate.state").at(-1)?.ack.status, "affirmed");
  c.send({type: "session.end"});
  await c.until((m) => m.type === "session.closing");
});

test("ADK prepare waits for the Live handshake", async (t: TestContext) => {
  const p = new Provider();
  p.hold = true;
  const live = new AdkLive(cfg(), "auto", "instr", [], undefined, p.sdk);
  t.after(() => live.close());
  let done = false;
  const pending = live.open().then(() => { done = true; });
  await until(() => p.setup !== undefined);
  await sleep(50);
  assert.equal(done, false);
  p.release();
  await Promise.race([pending, sleep(2000).then(() => { throw new Error("open did not complete"); })]);
  assert.equal(done, true);
});
