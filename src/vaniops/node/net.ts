import { createHash } from "node:crypto";
import { isIP } from "node:net";

function normalize(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let text = value.trim().toLowerCase();
  if (text.startsWith("[")) text = text.slice(1, text.indexOf("]") === -1 ? undefined : text.indexOf("]"));
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(":"));
  if (text.startsWith("::ffff:") && isIP(text.slice(7)) === 4) text = text.slice(7);
  return isIP(text) ? text : undefined;
}

/**
 * The address of the real client.
 *
 * Each trusted proxy appends the address of the peer that connected to it to X-Forwarded-For, so with `hops`
 * trusted proxies the client is the entry `hops` places from the right. Entries further left are supplied by the
 * client and can be forged, so they are never used. With no proxy configured, or a header that is too short
 * (a request that bypassed the proxy), the address of the TCP peer is used.
 */
export function clientIp(socketAddress: string | undefined, forwardedFor: string | string[] | undefined, hops: number): string {
  const peer = normalize(socketAddress) ?? "unknown";
  if (hops <= 0 || forwardedFor === undefined) return peer;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  const entries = header.split(",").map((item) => item.trim()).filter(Boolean);
  if (entries.length < hops) return peer;
  return normalize(entries[entries.length - hops]) ?? peer;
}

/** The client address of a request: from the edge's own header when one is configured, else by proxy hops. */
export function requestIp(req: {socket: {remoteAddress?: string}; headers: Record<string, string | string[] | undefined>},
  cfg: {client_ip_header: string | null; trusted_proxy_hops: number}): string {
  const direct = cfg.client_ip_header ? req.headers[cfg.client_ip_header.toLowerCase()] : undefined;
  return (typeof direct === "string" ? normalize(direct) : undefined) ??
    clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], cfg.trusted_proxy_hops);
}

/**
 * What rate limits count against. An IPv6 customer is normally handed a whole /64, so the last 64 bits are free to
 * rotate and must not count as a different caller.
 */
export function rateKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array<string>(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

/** A stable, non-reversible key for rate-limit documents, so addresses are not written to the database. */
export const identityKey = (identity: string) => createHash("sha256").update(identity).digest("hex").slice(0, 32);
