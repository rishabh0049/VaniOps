import { once } from "node:events";
import { WebSocket } from "ws";

export type Message = {type: string; [key: string]: unknown};

export class VoiceClient {
  private readonly messages: Message[] = [];
  private readonly pending = new Set<() => void>();
  audioFrames = 0;
  private closed = false;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data, binary) => {
      if (binary) this.audioFrames++;
      else this.messages.push(JSON.parse(data.toString()) as Message);
      this.wake();
    });
    ws.on("error", () => {});
    ws.on("close", () => { this.closed = true; this.wake(); });
  }

  static async connect(base: URL, token: string, origin = base.origin) {
    const target = new URL("/ws/voice", base);
    target.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(target, {origin, headers: token ? {Authorization: `Bearer ${token}`} : {}, handshakeTimeout: 5000});
    const client = new VoiceClient(ws);
    await once(ws, "open");
    return client;
  }

  send(message: Message | Buffer) { this.ws.send(Buffer.isBuffer(message) ? message : JSON.stringify(message)); }

  private wake() { for (const ready of this.pending) ready(); }

  next(predicate: string | ((message: Message) => boolean), ms = 10_000, rejectErrors = true): Promise<Message> {
    const matches = typeof predicate === "string" ? (message: Message) => message.type === predicate : predicate;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        clear();
        reject(new Error(`Timed out waiting for ${typeof predicate === "string" ? predicate : "a voice event"}`));
      }, ms);
      const clear = () => { this.pending.delete(check); clearTimeout(timeout); };
      const check = () => {
        const index = this.messages.findIndex((event) => matches(event) || (rejectErrors && event.type === "error"));
        if (index >= 0) {
          const [event] = this.messages.splice(index, 1);
          clear();
          if (matches(event)) resolve(event);
          else reject(new Error(`${event.code}: ${event.message}`));
        } else if (this.closed) {
          clear();
          reject(new Error("Voice socket closed"));
        }
      };
      this.pending.add(check);
      check();
    });
  }
}
