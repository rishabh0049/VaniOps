import {
  BaseTool, Gemini, InMemoryRunner, LiveRequestQueue, LlmAgent,
  type BaseLlmConnection, type Event, type LlmRequest, type RunAsyncToolRequest,
} from "@google/adk";
import {
  Behavior, FunctionResponseScheduling, type Content, type FunctionDeclaration,
  type GoogleGenAI, type LiveConnectParameters, type LiveServerMessage, type Session,
} from "@google/genai";
import type { Settings } from "./config.js";
import { liveConfig, OUT_RATE, usageOf, type Live, type LiveListener } from "./live.js";
import type { TurnMode } from "./protocol.js";
import { fail, type ToolResult } from "./result.js";
import { tools, type Runtime } from "./session-runtime.js";
import { describeError, newId, warn } from "./util.js";

const streamEnd = "application/x-vaniops-stream-end";
const appName = "vaniops";
const userId = "fitter";

function scheduling(name: string | undefined, dossier: boolean) {
  if (name === "cite_sources") return FunctionResponseScheduling.SILENT;
  if (name === "diagnose" && dossier) return FunctionResponseScheduling.WHEN_IDLE;
}

class SessionTool extends BaseTool {
  constructor(private readonly declaration: FunctionDeclaration,
    private readonly runtime: () => Runtime | undefined, private readonly cancelled: Set<string>) {
    super({name: declaration.name!, description: declaration.description!});
  }
  override _getDeclaration() { return structuredClone(this.declaration); }
  override async runAsync({args, toolContext}: RunAsyncToolRequest) {
    const id = toolContext.functionCallId ?? "";
    if (this.cancelled.has(id)) return fail("SESSION_NOT_FOUND", "tool call was cancelled");
    const rt = this.runtime();
    return rt ? rt.call(this.name, args, id) : fail("SESSION_NOT_FOUND", "no live session for this tool call");
  }
}

/** Supply Live API controls that the TypeScript ADK RunConfig and queue do not expose yet. */
class GatewayGemini extends Gemini {
  private session?: Session;
  constructor(private readonly cfg: Settings, private readonly abort: AbortSignal,
    private readonly observe: (message: LiveServerMessage) => void,
    private readonly client?: Pick<GoogleGenAI, "live">) {
    super({model: cfg.live_model, apiKey: cfg.google_api_key ?? undefined,
      vertexai: cfg.google_genai_use_enterprise, project: cfg.google_cloud_project ?? undefined,
      location: cfg.google_cloud_location});
  }

  override get liveApiClient(): GoogleGenAI {
    const sdk = this.client ?? super.liveApiClient;
    const live = new Proxy(sdk.live, {
      get: (target, key, receiver) => key === "connect"
        ? (parameters: LiveConnectParameters) => this.connectSdk(target, parameters)
        : Reflect.get(target, key, receiver),
    });
    // Gemini.connect uses only live.connect on this client. Keep the provider and its auth intact.
    return new Proxy(sdk, {
      get: (target, key, receiver) => key === "live" ? live : Reflect.get(target, key, receiver),
    }) as GoogleGenAI;
  }

  private async connectSdk(live: GoogleGenAI["live"], parameters: LiveConnectParameters) {
    const setup = Promise.withResolvers<void>();
    void setup.promise.catch(() => {});
    const cancel = () => {
      setup.reject(new Error("Gemini Live setup was cancelled"));
      this.session?.close();
    };
    this.abort.addEventListener("abort", cancel, {once: true});
    const callbacks = parameters.callbacks;
    try {
      this.session = await live.connect({...parameters, callbacks: {
        ...callbacks,
        onmessage: (message) => {
          if (message.setupComplete) setup.resolve();
          this.observe(message);
          callbacks.onmessage(message);
        },
        onclose: (event) => {
          setup.reject(new Error("Gemini Live connection closed during setup"));
          callbacks.onclose?.(event);
        },
        onerror: (event) => {
          setup.reject(new Error("Gemini Live connection failed"));
          callbacks.onerror?.(event);
        },
      }});
      if (this.abort.aborted) cancel();
      await setup.promise;
      return this.session;
    } finally { this.abort.removeEventListener("abort", cancel); }
  }

  override async connect(request: LlmRequest): Promise<BaseLlmConnection> {
    delete request.liveConnectConfig.enableAffectiveDialog;
    delete request.liveConnectConfig.proactivity;
    delete request.liveConnectConfig.thinkingConfig;
    // Gemini Developer API (AI Studio) rejects explicitVadSignal; only Agent Platform accepts it.
    if (this.cfg.google_genai_use_enterprise) request.liveConnectConfig.explicitVadSignal = this.cfg.explicit_vad_signal;
    else delete request.liveConnectConfig.explicitVadSignal;
    request.liveConnectConfig.sessionResumption ??= {};
    request.liveConnectConfig.abortSignal = this.abort;
    const connection = await super.connect(request);
    const session = this.session!;
    const close = () => { void connection.close().catch(() => {}); };
    this.abort.addEventListener("abort", close, {once: true});
    if (this.abort.aborted) close();
    return {
      sendHistory: (history) => connection.sendHistory(history),
      sendContent: (content) => connection.sendContent(this.toolResponse(content)),
      sendRealtime: async (blob) => {
        if (blob.mimeType === streamEnd) session.sendRealtimeInput({audioStreamEnd: true});
        else await connection.sendRealtime(blob);
      },
      sendActivityStart: async () => { await connection.sendActivityStart?.(); },
      sendActivityEnd: async () => { await connection.sendActivityEnd?.(); },
      receive: () => connection.receive(),
      close: async () => {
        this.abort.removeEventListener("abort", close);
        await connection.close();
      },
    };
  }

  private toolResponse(content: Content): Content {
    if (!content.parts?.some((part) => part.functionResponse)) return content;
    return {...content, parts: content.parts.map((part) => {
      const response = part.functionResponse;
      const schedule = scheduling(response?.name, this.cfg.dossier_preload);
      return response && schedule ? {...part, functionResponse: {...response, scheduling: schedule}} : part;
    })};
  }
}

export class AdkLive implements Live {
  readonly model: string;
  readonly region: string;
  readonly name = "adk";
  private runtime?: Runtime;
  private emit?: LiveListener;
  private readonly ready = Promise.withResolvers<void>();
  private readonly queue = new LiveRequestQueue();
  private readonly abort = new AbortController();
  private readonly cancelled = new Set<string>();
  private readonly modelConnection: GatewayGemini;
  private emittedInterruption = false;

  constructor(private readonly cfg: Settings, private readonly mode: TurnMode, private readonly instruction: string,
    private readonly vocab: string[], private readonly resume?: string, client?: Pick<GoogleGenAI, "live">) {
    this.model = cfg.live_model;
    this.region = cfg.google_genai_use_enterprise ? cfg.google_cloud_location : "global";
    this.modelConnection = new GatewayGemini(cfg, this.abort.signal, (message) => this.observe(message), client);
  }

  async open() {
    void this.run().then(() => {
      if (!this.abort.signal.aborted) this.emit?.({type: "closed"});
      this.ready.reject(new Error("ADK Live ended before setup"));
    }).catch((error: unknown) => {
      if (!this.abort.signal.aborted) warn("[adk-live.open] connection failed", describeError(error));
      this.ready.reject(new Error("ADK Live connection failed"));
      if (!this.abort.signal.aborted) this.emit?.({type: "closed"});
    });
    await this.ready.promise;
  }

  private async run() {
    const modelTools = tools.map((tool) => new SessionTool({...tool, behavior:
      scheduling(tool.name, this.cfg.dossier_preload) ? Behavior.NON_BLOCKING : Behavior.BLOCKING},
    () => this.runtime, this.cancelled));
    const agent = new LlmAgent({name: "vani", model: this.modelConnection, tools: modelTools,
      instruction: () => this.instruction});
    const runner = new InMemoryRunner({agent, appName});
    const sessionId = newId("live");
    await runner.sessionService.createSession({appName, userId, sessionId});
    const config = liveConfig(this.cfg, this.mode, this.instruction, this.vocab);
    for await (const event of runner.runLive({sessionId, userId, liveRequestQueue: this.queue,
      liveSessionResumptionHandle: this.resume, abortSignal: this.abort.signal,
      runConfig: {responseModalities: config.responseModalities,
        speechConfig: config.speechConfig, inputAudioTranscription: config.inputAudioTranscription,
        outputAudioTranscription: config.outputAudioTranscription, realtimeInputConfig: config.realtimeInputConfig,
        contextWindowCompression: config.contextWindowCompression}})) {
      this.event(event);
    }
  }

  start(runtime: Runtime, emit: LiveListener) { this.runtime = runtime; this.emit = emit; }
  audio(pcm: Buffer) { this.queue.sendRealtime({data: pcm.toString("base64"), mimeType: "audio/pcm;rate=16000"}); }
  streamEnd() { if (this.mode !== "ptt") this.queue.sendRealtime({data: "", mimeType: streamEnd}); }
  activity(start: boolean) { if (start) this.queue.sendActivityStart(); else this.queue.sendActivityEnd(); }
  text(text: string) { this.queue.sendContent({role: "user", parts: [{text}]}); }
  close() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.queue.close();
  }

  private observe(message: LiveServerMessage) {
    if (message.setupComplete) this.ready.resolve();
    const emit = this.emit;
    if (!emit) return;
    const ids = message.toolCallCancellation?.ids;
    if (ids?.length) {
      for (const id of ids) this.cancelled.add(id);
      emit({type: "tool_cancelled", ids});
    }
    const content = message.serverContent;
    const interim = content?.interimInputTranscription;
    if (interim?.text && !content?.inputTranscription) emit({type: "input", text: interim.text, final: false});
    if (message.voiceActivity?.voiceActivityType === "ACTIVITY_END" ||
      message.voiceActivityDetectionSignal?.vadSignalType === "VAD_SIGNAL_TYPE_EOS") emit({type: "vad_end"});
    if (message.goAway) emit({type: "go_away", seconds: Number.parseFloat(message.goAway.timeLeft ?? "0") || 0});
  }

  private event(event: Event) {
    const emit = this.emit;
    if (!emit) return;
    for (const part of event.content?.parts ?? []) {
      const audio = part.inlineData;
      if (audio?.data && audio.mimeType?.startsWith("audio/")) {
        emit({type: "audio", bytes: Buffer.from(audio.data, "base64"),
          rate: Number(/rate=(\d+)/.exec(audio.mimeType)?.[1] ?? OUT_RATE)});
      }
      if (part.functionCall?.name) emit({type: "tool_call", name: part.functionCall.name});
      if (part.functionResponse?.name && part.functionResponse.response) {
        const response = part.functionResponse.response as unknown as ToolResult;
        emit({type: "tool_result", name: part.functionResponse.name, result: response});
      }
    }
    const tin = event.inputTranscription;
    if (tin && (tin.text || tin.finished)) emit({type: "input", text: tin.text ?? "", final: Boolean(tin.finished)});
    const tout = event.outputTranscription;
    if (tout?.text) emit({type: "output", text: tout.text, final: Boolean(tout.finished)});
    if (event.interrupted && !this.emittedInterruption) {
      this.emittedInterruption = true;
      emit({type: "interrupted"});
    }
    const meta = event.usageMetadata;
    if (meta) {
      // ADK forwards the Live UsageMetadata unchanged (response*), while text events carry candidates*.
      const live = meta as {responseTokensDetails?: typeof meta.candidatesTokensDetails; responseTokenCount?: number};
      emit({type: "usage", usage: usageOf({...meta, responseTokensDetails: meta.candidatesTokensDetails ?? live.responseTokensDetails,
        responseTokenCount: meta.candidatesTokenCount ?? live.responseTokenCount})});
    }
    if (event.turnComplete) {
      this.cancelled.clear();
      this.emittedInterruption = false;
      emit({type: "turn_complete"});
    }
    const resume = event.liveSessionResumptionUpdate;
    if (resume?.resumable && resume.newHandle) emit({type: "resume", handle: resume.newHandle});
  }
}
