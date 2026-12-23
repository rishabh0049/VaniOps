import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { LiveServerMessage, type GoogleGenAI, type LiveConnectParameters, type Session } from "@google/genai";
import { VoiceClient } from "../../scripts/node/client.js";
import { AdkLive } from "../../src/vaniops/node/adk-live.js";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";
import { liveConfig } from "../../src/vaniops/node/live.js";

const cfg = settings({ENV: "test", GOOGLE_API_KEY: "simulated-provider", LIVE_BACKEND: "adk", REPO_BACKEND: "memory", REPLY_QUIET_MS: "10"},
  "tests/node/nonexistent.env");
const origin = "http://localhost:8080";

class ScriptedProvider {
  setup?: LiveConnectParameters;
  activity: string[] = [];
  private started = false;
  private readonly connection = {
    sendRealtimeInput: (data: {text?: string; audioStreamEnd?: boolean; activityStart?: object; activityEnd?: object}) => {
      if (data.audioStreamEnd) this.activity.push("stream_end");
      if (data.activityStart) this.activity.push("start");
      if (data.activityEnd) this.activity.push("end");
      if (data.text) this.receiveText(data.text);
    },
    sendClientContent: (data: {turns: Array<{parts: Array<{text?: string}>}>}) => {
      for (const turn of data.turns) for (const part of turn.parts) if (part.text) this.receiveText(part.text);
    },
    sendToolResponse: (data: {functionResponses: Array<{id: string; response: {data: Record<string, unknown>}}>}) => {
      for (const response of data.functionResponses) {
        if (response.id === "request-iso") {
          this.receive({serverContent: {outputTranscription: {text: String(response.response.data.say_hint)}}});
          this.receive({serverContent: {turnComplete: true}});
          this.challenge = String(response.response.data.challenge_id);
        } else if (response.id === "resolve-iso") {
          this.receive({serverContent: {outputTranscription: {text: "Confirmed acknowledgement."}}});
          this.receive({serverContent: {turnComplete: true}});
        }
      }
    },
    close: () => { this.setup?.callbacks.onclose?.({code: 1000} as CloseEvent); },
  };
  private challenge = "";
  readonly sdk = {live: {connect: async (parameters: LiveConnectParameters) => {
    this.setup = parameters;
    this.receive({setupComplete: {sessionId: "local-adk-transport"}});
    return this.connection as unknown as Session;
  }}} as Pick<GoogleGenAI, "live">;
  private receive(data: Partial<LiveServerMessage>) {
    this.setup?.callbacks.onmessage(Object.assign(new LiveServerMessage(), data));
  }
  private receiveText(text: string) {
    if (text === "session started" && !this.started) {
      this.started = true;
      this.receive({serverContent: {outputTranscription: {text: "Namaste."}, modelTurn: {role: "model",
        parts: [{inlineData: {mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64")}}]}}});
      this.receive({serverContent: {turnComplete: true}});
    } else if (text === "Request acknowledgement") {
      this.receive({toolCall: {functionCalls: [{id: "request-iso", name: "request_confirmation", args: {kind: "isolation_ack"}}]}});
    } else if (text === "haan") {
      this.receive({toolCall: {functionCalls: [{id: "resolve-iso", name: "resolve_confirmation", args: {challenge_id: this.challenge}}]}});
    }
  }
}

async function fixture(t: TestContext) {
  const provider = new ScriptedProvider();
  const app = await createGateway(cfg, {liveFactory: (_asset, mode, resume) =>
    new AdkLive(cfg, mode, "Fictional test setup", ["6205-2RS"], resume, provider.sdk)});
  t.after(() => app.close());
  const base = new URL(`http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`);
  return {app, provider, client: await VoiceClient.connect(base, "", origin)};
}

test("ADK Live runner takes the guarded acknowledgement route with simulated Gemini", async (t) => {
  const {client, provider, app} = await fixture(t);
  client.send({type: "session.prepare", asset_id: "DRV-07", turn_mode: "ptt"});
  const preparation = await client.next("session.prepared");
  assert.equal(provider.setup?.config?.explicitVadSignal, undefined);
  assert.equal(provider.setup?.config?.realtimeInputConfig?.automaticActivityDetection?.disabled, true);
  for (const field of ["proactivity", "enableAffectiveDialog", "thinkingConfig"]) {
    assert.equal(Object.hasOwn(provider.setup?.config ?? {}, field), false, field);
  }
  client.send({type: "session.start", asset_id: "DRV-07", turn_mode: "ptt", prepared_id: preparation.prepared_id});
  const ready = await client.next("session.ready");
  assert.equal(ready.backend, "adk");
  await client.next("turn.complete");
  assert.ok(client.audioFrames > 0);
  client.send({type: "text.send", text: "Request acknowledgement"});
  await client.next("turn.complete");
  client.send({type: "text.send", text: "haan"});
  const state = await client.next((event) => event.type === "gate.state" && (event.ack as {status: string})?.status === "affirmed");
  assert.equal((state.ack as {status: string}).status, "affirmed");
  assert.equal((await app.service.sessions.repo.getSession(String(ready.session_id)))?.isolation["DRV-07"]?.reply_text, "haan");
});

test("ADK Live forwards ordered auto-mode audio end through Gemini's supported public method", async (t) => {
  const {client, provider} = await fixture(t);
  client.send({type: "session.start", asset_id: "DRV-07", turn_mode: "auto"});
  await client.next("session.ready");
  await client.next("turn.complete");
  client.send({type: "turn.start"});
  client.send({type: "mic.state", muted: true});
  client.send({type: "turn.end"});
  for (let tries = 0; tries < 30 && provider.activity.length < 3; tries++) await sleep(10);
  assert.deepEqual(provider.activity, ["start", "stream_end", "end"]);
});

test("Gemini client config includes timing, compression and transcription vocabulary", () => {
  const config = liveConfig(cfg, "ptt", "example", ["DRV-07"], "resumable");
  assert.deepEqual(config.sessionResumption, {handle: "resumable"});
  assert.deepEqual(config.inputAudioTranscription, {languageCodes: ["hi-IN", "en-IN"], customVocabulary: ["DRV-07"]});
  assert.equal(config.contextWindowCompression?.slidingWindow?.targetTokens, "4000");
});
