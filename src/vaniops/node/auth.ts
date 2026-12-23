import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Settings } from "./config.js";
import { debug, warn } from "./util.js";

const digest = (value: string) => createHash("sha256").update(value).digest();
export function tokenOk(token: string | null | undefined, cfg: Settings) {
  if (!cfg.shared_token) return cfg.env !== "prod";
  return Boolean(token && timingSafeEqual(digest(token), digest(cfg.shared_token)));
}
export function bearer(header: string | undefined) {
  return header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() || undefined : undefined;
}

export type Role = "worker" | "supervisor" | "admin";
const rank: Record<Role, number> = {worker: 1, supervisor: 2, admin: 3};
export const isRole = (value: unknown): value is Role => typeof value === "string" && Object.hasOwn(rank, value);

/** Who is calling. `via` says how they proved it: the shared token, a Firebase sign-in, or an open dev server. */
export interface Principal { uid: string; role: Role; name: string; via: "token" | "firebase" | "dev" }
export const allows = (principal: Principal, minimum: Role) => rank[principal.role] >= rank[minimum];

export type AuthFailure = "missing" | "invalid" | "no_role";
export type AuthResult = {ok: true; principal: Principal} | {ok: false; reason: AuthFailure};
const looksLikeJwt = (token: string) => /^[\w-]{4,}\.[\w-]{4,}\.[\w-]{4,}$/.test(token);
const jwksOutage = new Set(["ERR_JWKS_TIMEOUT", "ERR_JOSE_GENERIC"]);

export class Authenticator {
  private readonly keys?: JWTVerifyGetKey;
  private readonly now: () => Date;

  constructor(private readonly cfg: Settings, options: {keys?: JWTVerifyGetKey; now?: () => Date} = {}) {
    this.now = options.now ?? (() => new Date());
    if (cfg.firebase_project_id) {
      this.keys = options.keys ?? createRemoteJWKSet(new URL(cfg.firebase_jwks_url),
        {timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 3_600_000});
    }
  }

  get firebase() { return Boolean(this.keys); }

  async authenticate(token: string | null | undefined): Promise<AuthResult> {
    const {cfg} = this;
    // Anonymous visitors of the public sandbox: enough to issue the mock permit, never the admin controls.
    if (cfg.open_sandbox) return {ok: true, principal: {uid: "visitor", role: "supervisor", name: "visitor", via: "dev"}};
    if (!cfg.shared_token && !this.keys) {
      return cfg.env === "prod" ? {ok: false, reason: "missing"}
        : {ok: true, principal: {uid: "dev", role: "admin", name: "dev", via: "dev"}};
    }
    if (!token) return {ok: false, reason: "missing"};
    if (this.keys && looksLikeJwt(token)) {
      const verified = await this.verify(token);
      if (verified.ok || verified.reason === "no_role") return verified;
    }
    if (cfg.shared_token && tokenOk(token, cfg)) {
      return {ok: true, principal: {uid: "shared-token", role: "admin", name: "shared-token", via: "token"}};
    }
    return {ok: false, reason: "invalid"};
  }

  private async verify(token: string): Promise<AuthResult> {
    const project = this.cfg.firebase_project_id!;
    const now = this.now();
    let payload;
    try {
      ({payload} = await jwtVerify(token, this.keys!, {issuer: `https://securetoken.google.com/${project}`, audience: project,
        algorithms: ["RS256"], clockTolerance: 5, currentDate: now}));
    } catch (error) {
      const code = error instanceof errors.JOSEError ? error.code : "unexpected";
      (jwksOutage.has(code) || code === "unexpected" ? warn : debug)("[auth] firebase token rejected", {code});
      return {ok: false, reason: "invalid"};
    }
    const {sub, auth_time: authTime, role} = payload;
    if (typeof sub !== "string" || !sub || sub.length > 128) return {ok: false, reason: "invalid"};
    if (typeof authTime !== "number" || authTime > now.getTime() / 1000 + 5) return {ok: false, reason: "invalid"};
    if (!isRole(role)) return {ok: false, reason: "no_role"};
    const label = [payload.name, payload.email].find((value): value is string => typeof value === "string" && Boolean(value.trim()));
    return {ok: true, principal: {uid: sub, role, name: (label ?? sub).trim().slice(0, 80), via: "firebase"}};
  }
}
