import { readFileSync } from "node:fs";
import { setImmediate, setTimeout } from "node:timers/promises";
import {
  EndSensitivity, GoogleGenAI, MediaModality, Modality, StartSensitivity,
  type FunctionCall, type LiveConnectConfig, type LiveServerMessage, type Session, type UsageMetadata,
} from "@google/genai";
import { splitCsv, type Settings } from "./config.js";
import type { TurnMode } from "./protocol.js";
import { type ToolResult } from "./result.js";
import { tools, type Runtime } from "./session-runtime.js";
import { Serial } from "./util.js";

export const GREETING = "session started";
export const OUT_RATE = 24000;
export interface Usage {
  prompt_audio: number; prompt_text: number; response_audio: number; response_text: number;
  cached: number; total: number;
}
export const emptyUsage = (): Usage => ({prompt_audio: 0, prompt_text: 0, response_audio: 0, response_text: 0, cached: 0, total: 0});
export type LiveEvent =
  | {type: "audio"; bytes: Buffer; rate: number}
  | {type: "input" | "output"; text: string; final: boolean}
  | {type: "tool_call"; name: string}
  | {type: "tool_result"; name: string; result: ToolResult}
  | {type: "tool_cancelled"; ids: string[]}
  | {type: "turn_complete" | "interrupted" | "vad_end" | "closed"}
  | {type: "go_away"; seconds: number}
  | {type: "usage"; usage: Usage}
  | {type: "resume"; handle: string};
export type LiveListener = (event: LiveEvent) => void;

export interface Live {
  readonly name: string;
  readonly model: string;
  readonly region: string;
  open(): Promise<void>;
  start(runtime: Runtime, emit: LiveListener): void;
  audio(pcm: Buffer): void;
  activity(start: boolean): void;
  streamEnd(): void;
  text(text: string): void;
  close(): void;
}

interface ScenarioEvent {
  type: string; at_ms?: number; name?: string; text?: string; ms?: number;
  args?: Record<string, unknown>; cancel?: boolean; seconds?: number; ids?: string[];
}
export interface Scenario {
  turns: Array<{user: {text: string; speech_end_ms?: number}; agent: {events: ScenarioEvent[]}}>;
  drop_connection_at_ms?: number;
}
export function readScenario(path: string): Scenario {
  return JSON.parse(readFileSync(path, "utf8")) as Scenario;
}

const fakeFrame = Buffer.alloc(960);
for (let i = 0; i < fakeFrame.length / 2; i++) {
  fakeFrame.writeInt16LE(Math.trunc(3000 * Math.sin(2 * Math.PI * 220 * i / OUT_RATE)), 2 * i);
}

export function rmsDbfs(pcm: Buffer) {
  if (pcm.length < 2) return -120;
  let square = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) square += pcm.readInt16LE(i) ** 2;
  return Math.max(-120, 10 * Math.log10(square / Math.floor(pcm.length / 2) / (32768 ** 2)));
}

const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
export class FakeLive implements Live {
  readonly name = "fake";
  readonly model = "fake-live";
  readonly region = "local";
  private runtime?: Runtime;
  private emit?: LiveListener;
  private readonly played = new Set<number>();
  private readonly results = new Map<string, ToolResult>();
  private readonly queue = new Serial();
  private readonly abort = new AbortController();
  private heard = false;
  private silence = 0;
  private callCount = 0;

  constructor(private readonly scenario: Scenario, private readonly scale: number) {}
  async open() {}
  start(runtime: Runtime, emit: LiveListener) {
    this.runtime = runtime;
    this.emit = emit;
    if (this.scenario.drop_connection_at_ms !== undefined) {
      void this.pause(this.scenario.drop_connection_at_ms * Math.max(this.scale, 0.001)).then(() => {
        if (!this.abort.signal.aborted) this.emit?.({type: "closed"});
      }).catch(() => {});
    }
  }
  audio(pcm: Buffer) {
    if (rmsDbfs(pcm) > -50) {
      this.heard = true;
      this.silence = 0;
    } else if (this.heard) {
      this.silence += pcm.length / 32;
      if (this.silence >= 1000) this.streamEnd();
    }
  }
  activity(start: boolean) {
    if (!start) this.trigger(this.next(), true);
  }
  streamEnd() { if (this.heard) this.trigger(this.next(), true); }
  text(text: string) {
    const index = this.scenario.turns.findIndex((turn, i) =>
      !this.played.has(i) && normalize(turn.user.text) === normalize(text));
    this.trigger(index < 0 && text !== GREETING ? this.next() : index, false);
  }
  close() { this.abort.abort(); }

  private next() {
    return this.scenario.turns.findIndex((turn, i) => !this.played.has(i) && turn.user.text !== GREETING);
  }
  private trigger(index: number, voice: boolean) {
    this.heard = false;
    this.silence = 0;
    if (index < 0 || this.abort.signal.aborted) return;
    this.played.add(index);
    void this.queue.run(() => this.play(index, voice)).catch(() => {
      if (!this.abort.signal.aborted) this.emit?.({type: "closed"});
    });
  }
  private pause(ms: number) {
    const options = {signal: this.abort.signal};
    return ms < 1 ? setImmediate(undefined, options) : setTimeout(ms, undefined, options);
  }
  private resolve(value: unknown): unknown {
    if (typeof value === "string" && value.startsWith("$")) {
      const [name, ...keys] = value.slice(1).split(".");
      const source = this.results.get(name);
      const lookup = (root: unknown) => keys.reduce<unknown>((item, key) =>
        item && typeof item === "object" ? (item as Record<string, unknown>)[key] : undefined, root);
      return lookup(source) ?? lookup(source?.data) ?? null;
    }
    if (Array.isArray(value)) return value.map((item) => this.resolve(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.resolve(item)]));
    }
    return value;
  }
  private async play(index: number, voice: boolean) {
    if (!this.emit || !this.runtime) return;
    const {user, agent} = this.scenario.turns[index];
    if (voice) {
      this.emit({type: "vad_end"});
      this.emit({type: "input", text: user.text, final: true});
    }
    const start = performance.now();
    let audioMs = 0;
    let completed = false;
    for (const event of agent.events) {
      await this.pause(start + (event.at_ms ?? 0) * this.scale - performance.now());
      switch (event.type) {
        case "tool_call": {
          const name = event.name ?? "";
          const call = `call-${++this.callCount}`;
          this.emit({type: "tool_call", name});
          const result = await this.runtime.call(name, this.resolve(event.args ?? {}) as Record<string, unknown>, call);
          this.results.set("last", result);
          this.results.set(name, result);
          this.emit(event.cancel ? {type: "tool_cancelled", ids: [call]} : {type: "tool_result", name, result});
          break;
        }
        case "output_transcript":
          this.emit({type: "output", text: (event.text ?? "").replace(/\{(\$[\w.]+)\}/g, (_m, key: string) =>
            String(this.resolve(key) ?? "")), final: false});
          break;
        case "audio_out": {
          const ms = event.ms ?? 200;
          audioMs += ms;
          const began = performance.now();
          for (let i = 0; i < Math.max(1, Math.floor(ms / 20)); i++) {
            this.emit({type: "audio", bytes: fakeFrame, rate: OUT_RATE});
            await this.pause(began + (i + 1) * 20 * this.scale - performance.now());
          }
          break;
        }
        case "turn_complete": completed = true; break;
        case "interrupted": this.emit({type: "interrupted"}); break;
        case "go_away": this.emit({type: "go_away", seconds: event.seconds ?? 60}); break;
        case "tool_cancelled": this.emit({type: "tool_cancelled", ids: this.resolve(event.ids ?? []) as string[]}); break;
      }
    }
    const speech = user.speech_end_ms ?? 0;
    this.emit({type: "usage", usage: {...emptyUsage(), prompt_audio: Math.trunc(speech / 40),
      response_audio: Math.trunc(audioMs / 40), total: Math.trunc((audioMs + speech) / 40)}});
    if (completed) this.emit({type: "turn_complete"});
  }
}

export function geminiClient(cfg: Settings) {
  return new GoogleGenAI(cfg.google_genai_use_enterprise
    ? {vertexai: true, project: cfg.google_cloud_project ?? undefined, location: cfg.google_cloud_location}
    : {apiKey: cfg.google_api_key ?? undefined});
}

export function liveConfig(cfg: Settings, mode: TurnMode, instruction: string, vocab: string[], resume?: string): LiveConnectConfig {
  const transcription = {languageCodes: splitCsv(cfg.transcription_languages), customVocabulary: vocab.slice(0, 100)};
  if (!transcription.languageCodes.length) delete (transcription as {languageCodes?: string[]}).languageCodes;
  if (!transcription.customVocabulary.length) delete (transcription as {customVocabulary?: string[]}).customVocabulary;
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: instruction,
    tools: [{functionDeclarations: tools}],
    speechConfig: {voiceConfig: {prebuiltVoiceConfig: {voiceName: cfg.live_voice}},
      languageCode: cfg.google_genai_use_enterprise ? cfg.live_language_code ?? undefined : undefined},
    inputAudioTranscription: transcription,
    outputAudioTranscription: transcription,
    explicitVadSignal: cfg.google_genai_use_enterprise ? cfg.explicit_vad_signal : undefined,
    realtimeInputConfig: {automaticActivityDetection: {
      disabled: mode === "ptt" || undefined,
      startOfSpeechSensitivity: cfg.vad_start_sensitivity ? StartSensitivity[`START_SENSITIVITY_${cfg.vad_start_sensitivity}`] : undefined,
      endOfSpeechSensitivity: cfg.vad_end_sensitivity ? EndSensitivity[`END_SENSITIVITY_${cfg.vad_end_sensitivity}`] : undefined,
      prefixPaddingMs: cfg.vad_prefix_padding_ms ?? undefined, silenceDurationMs: cfg.vad_silence_ms ?? undefined,
    }},
    sessionResumption: resume ? {handle: resume} : {},
    contextWindowCompression: {triggerTokens: String(cfg.compression_trigger_tokens),
      slidingWindow: {targetTokens: String(cfg.compression_target_tokens)}},
  };
}

export function usageOf(meta: UsageMetadata): Usage {
  const by = (details: UsageMetadata["promptTokensDetails"], mode: MediaModality) =>
    (details ?? []).filter((row) => row.modality === mode).reduce((n, row) => n + (row.tokenCount ?? 0), 0);
  return {prompt_audio: by(meta.promptTokensDetails, MediaModality.AUDIO),
    prompt_text: by(meta.promptTokensDetails, MediaModality.TEXT) || (!meta.promptTokensDetails?.length ? meta.promptTokenCount ?? 0 : 0),
    response_audio: by(meta.responseTokensDetails, MediaModality.AUDIO),
    response_text: by(meta.responseTokensDetails, MediaModality.TEXT) || (!meta.responseTokensDetails?.length ? meta.responseTokenCount ?? 0 : 0),
    cached: meta.cachedContentTokenCount ?? 0, total: meta.totalTokenCount ?? 0};
}

export class GeminiLive implements Live {
  readonly name = "genai";
  readonly model: string;
  readonly region: string;
  private session?: Session;
  private runtime?: Runtime;
  private emit?: LiveListener;
  private closed = false;
  private readonly pending = new Set<string>();
  private readonly abort = new AbortController();

  constructor(private readonly cfg: Settings, private readonly mode: TurnMode, private readonly instruction: string,
    private readonly vocab: string[], private readonly resume?: string,
    private readonly client: Pick<GoogleGenAI, "live"> = geminiClient(cfg)) {
    this.model = cfg.live_model;
    this.region = cfg.google_genai_use_enterprise ? cfg.google_cloud_location : "global";
  }
  async open() {
    const setup = Promise.withResolvers<void>();
    const config = liveConfig(this.cfg, this.mode, this.instruction, this.vocab, this.resume);
    // Attach a rejection handler while the SDK completes the WebSocket handshake.
    void setup.promise.catch(() => {});
    this.session = await this.client.live.connect({model: this.model, config: {...config, abortSignal: this.abort.signal},
      callbacks: {
        onmessage: (message) => {
          if (message.setupComplete) setup.resolve();
          this.receive(message);
        },
        onerror: () => { setup.reject(new Error("Gemini Live connection failed")); },
        onclose: () => {
          setup.reject(new Error("Gemini Live connection closed"));
          if (!this.closed) this.emit?.({type: "closed"});
        },
      }});
    if (this.closed) this.session.close();
    await setup.promise;
  }
  start(runtime: Runtime, emit: LiveListener) { this.runtime = runtime; this.emit = emit; }
  audio(pcm: Buffer) {
    this.session?.sendRealtimeInput({audio: {data: pcm.toString("base64"), mimeType: "audio/pcm;rate=16000"}});
  }
  activity(start: boolean) {
    this.session?.sendRealtimeInput(start ? {activityStart: {}} : {activityEnd: {}});
  }
  streamEnd() { if (this.mode !== "ptt") this.session?.sendRealtimeInput({audioStreamEnd: true}); }
  text(text: string) {
    this.session?.sendClientContent({turns: [{role: "user", parts: [{text}]}], turnComplete: true});
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.pending.clear();
    this.session?.close();
  }

  private async call(calls: FunctionCall[]) {
    const responses = await Promise.all(calls.map(async ({id, name, args}) => {
      if (!id || !name || !this.runtime) return;
      this.pending.add(id);
      this.emit?.({type: "tool_call", name});
      const result = await this.runtime.call(name, args ?? {}, id);
      if (!this.pending.delete(id)) return;
      this.emit?.({type: "tool_result", name, result});
      return {id, name, response: {...result}};
    }));
    const ready = responses.filter((response) => response !== undefined);
    if (ready.length && !this.closed) this.session?.sendToolResponse({functionResponses: ready});
  }

  private receive(message: LiveServerMessage) {
    const emit = this.emit;
    if (!emit || this.closed) return;
    const content = message.serverContent;
    for (const part of content?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
        emit({type: "audio", bytes: Buffer.from(part.inlineData.data, "base64"),
          rate: Number(/rate=(\d+)/.exec(part.inlineData.mimeType)?.[1] ?? OUT_RATE)});
      }
    }
    const input = content?.inputTranscription ?? content?.interimInputTranscription;
    if (input && (input.text || input.finished)) emit({type: "input", text: input.text ?? "", final: Boolean(input.finished)});
    const output = content?.outputTranscription;
    if (output?.text) emit({type: "output", text: output.text, final: Boolean(output.finished)});
    const ids = message.toolCallCancellation?.ids;
    if (ids?.length) {
      for (const id of ids) this.pending.delete(id);
      emit({type: "tool_cancelled", ids});
    }
    if (message.toolCall?.functionCalls?.length) void this.call(message.toolCall.functionCalls).catch(() => emit({type: "closed"}));
    if (message.voiceActivity?.voiceActivityType === "ACTIVITY_END" ||
      message.voiceActivityDetectionSignal?.vadSignalType === "VAD_SIGNAL_TYPE_EOS") emit({type: "vad_end"});
    if (content?.interrupted) emit({type: "interrupted"});
    if (message.usageMetadata) emit({type: "usage", usage: usageOf(message.usageMetadata)});
    if (content?.turnComplete) emit({type: "turn_complete"});
    const resume = message.sessionResumptionUpdate;
    if (resume?.resumable && resume.newHandle) emit({type: "resume", handle: resume.newHandle});
    if (message.goAway) emit({type: "go_away", seconds: Number.parseFloat(message.goAway.timeLeft ?? "0") || 0});
  }
}
