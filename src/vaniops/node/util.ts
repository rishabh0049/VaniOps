import { randomUUID } from "node:crypto";
import { setTimeout as timersDelay } from "node:timers/promises";

export interface Clock { now(): Date; monotonic(): number }
export const systemClock: Clock = { now: () => new Date(), monotonic: () => performance.now() / 1000 };
export const newId = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").slice(0,12)}`;
export const later = (ms: number) => timersDelay(ms);
export const round = (value: number, digits: number) => Number(value.toFixed(digits));

export async function deadline<T>(job: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([job, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Operation timed out")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export class Serial {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

/** Error name and message for logs, with API keys and key-like query values removed. */
export function describeError(error: unknown): {error: string; message: string} {
  const source = error instanceof Error ? error : new Error(String(error));
  const message = source.message
    .replace(/(key|token|api_key|apikey)=[^&\s"']+/gi, "$1=[redacted]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .slice(0, 400);
  return {error: source.name, message};
}

const severities = {DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40} as const;
export type Severity = keyof typeof severities;
let threshold: number = severities.INFO;

/** Set the minimum severity that is written; unknown names keep the current level. */
export function setLogLevel(name: string): void {
  const level = severities[name.toUpperCase() as Severity];
  if (level !== undefined) threshold = level;
}

/**
 * One JSON object per line. Cloud Logging reads `severity`, `message` and `time`; `level`, `msg`, `ts` and `ctx`
 * are kept for readers of the older format. Warnings and errors go to stderr, the rest to stdout.
 */
export function log(severity: Severity, event: string, data: Record<string, unknown> = {}): void {
  if (severities[severity] < threshold) return;
  const now = new Date();
  const stream = severities[severity] >= severities.WARNING ? process.stderr : process.stdout;
  const {trace, ...ctx} = data;
  stream.write(JSON.stringify({severity, message: event, time: now.toISOString(), ts: now, level: severity, msg: event, ctx,
    ...(typeof trace === "string" ? {"logging.googleapis.com/trace": trace} : {})}) + "\n");
}

export const debug = (event: string, data: Record<string, unknown> = {}) => log("DEBUG", event, data);
export const info = (event: string, data: Record<string, unknown> = {}) => log("INFO", event, data);
export const warn = (event: string, data: Record<string, unknown> = {}) => log("WARNING", event, data);
export const error = (event: string, data: Record<string, unknown> = {}) => log("ERROR", event, data);

/**
 * A request target as a path on this server. "//host" is a path here, never a host, and nothing a client sends can
 * make this throw; unparseable targets give undefined.
 */
export function requestUrl(target: string | undefined): URL | undefined {
  try { return new URL("http://localhost" + (target?.startsWith("/") ? target : "/")); }
  catch { return undefined; }
}

/** A request path and query for logs, with the values of the named query keys removed. Never throws. */
export function redactUrl(url: string, keys: string[]): string {
  const parsed = requestUrl(url);
  if (!parsed) return "[unparseable]";
  for (const key of keys) if (parsed.searchParams.has(key)) parsed.searchParams.set(key, "[redacted]");
  return parsed.pathname + parsed.search;
}
