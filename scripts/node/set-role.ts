import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { isRole } from "../../src/vaniops/node/auth.js";
import { isMain, parseCli, runMain } from "./cli.js";

/**
 * Create sign-in accounts and give them a role, using the Identity Toolkit admin API. The role is a custom claim
 * on the account; the service reads it from the signed token. It takes effect the next time the person's token
 * is renewed (within an hour) or when they sign in again.
 */
export interface RoleRequest {
  project: string;
  email: string;
  role: string; // worker | supervisor | admin | none
  token: string;
  create?: boolean;
  name?: string;
  apiKey?: string; // to email a password-reset link to a new account
  fetchImpl?: typeof fetch;
}
export interface RoleOutcome { email: string; uid: string; role: string; created: boolean; resetEmailSent: boolean }

const HOST = "https://identitytoolkit.googleapis.com";
const emailShape = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function setRole(request: RoleRequest): Promise<RoleOutcome> {
  const {project, token, create = false, name, apiKey} = request;
  const email = request.email.trim().toLowerCase();
  const role = request.role;
  if (!emailShape.test(email)) throw new Error(`"${request.email}" is not an email address`);
  if (role !== "none" && !isRole(role)) throw new Error(`role must be worker, supervisor, admin or none (got "${role}")`);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new Error(`"${project}" is not a valid project id`);
  const doFetch = request.fetchImpl ?? fetch;

  async function call(path: string, body: unknown, key?: string) {
    const url = `${HOST}${path}${key ? `?key=${encodeURIComponent(key)}` : ""}`;
    const response = await doFetch(url, {method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify(body),
      headers: {"Content-Type": "application/json", ...(key ? {} : {Authorization: `Bearer ${token}`, "x-goog-user-project": project})}});
    const data = await response.json().catch(() => ({})) as {error?: {message?: string}} & Record<string, unknown>;
    if (!response.ok) throw new Error(`${path.split("/").pop()} failed (${response.status}): ${data.error?.message ?? "no detail"}`);
    return data;
  }

  const found = await call(`/v1/projects/${project}/accounts:lookup`, {email: [email]}) as {users?: Array<{localId: string}>};
  let uid = found.users?.[0]?.localId;
  let created = false;
  let resetEmailSent = false;
  if (!uid) {
    if (!create) throw new Error(`No account for ${email}. Add --create to make one.`);
    // The password is random and never shown: the person sets their own through the reset link.
    const made = await call(`/v1/projects/${project}/accounts`, {email, password: randomBytes(24).toString("base64url"),
      emailVerified: true, ...(name ? {displayName: name} : {})}) as {localId?: string};
    if (!made.localId) throw new Error("The account was created but no user id came back");
    uid = made.localId;
    created = true;
    if (apiKey) {
      await call("/v1/accounts:sendOobCode", {requestType: "PASSWORD_RESET", email}, apiKey);
      resetEmailSent = true;
    }
  }
  await call(`/v1/projects/${project}/accounts:update`, {localId: uid, customAttributes: JSON.stringify(role === "none" ? {} : {role})});
  return {email, uid, role, created, resetEmailSent};
}

/** An access token for the signed-in gcloud user, or ACCESS_TOKEN from the environment. */
export async function accessToken(env: NodeJS.ProcessEnv = process.env,
  run: (file: string, args: string[]) => Promise<{stdout: string}> = promisify(execFile)) {
  if (env.ACCESS_TOKEN) return env.ACCESS_TOKEN.trim();
  const {stdout} = await run("gcloud", ["auth", "print-access-token"]);
  const token = stdout.trim();
  if (!token) throw new Error("gcloud returned no access token. Run: gcloud auth login");
  return token;
}

if (isMain(import.meta.url)) {
  await runMain(async () => {
    const {values} = parseCli("set-role", "Create a sign-in account and set its role (worker, supervisor, admin, or none to remove access).", {
      project: {type: "string", required: true, help: "Google Cloud project id"},
      email: {type: "string", required: true, help: "The person's email address"},
      role: {type: "string", required: true, choices: ["worker", "supervisor", "admin", "none"], help: "Role to give"},
      create: {type: "boolean", help: "Create the account if it does not exist"},
      name: {type: "string", help: "Display name for a new account"},
      "api-key": {type: "string", help: "Web API key; with --create, emails the person a link to set their password"},
    });
    const outcome = await setRole({project: String(values.project), email: String(values.email), role: String(values.role),
      token: await accessToken(), create: Boolean(values.create), name: values.name === undefined ? undefined : String(values.name),
      apiKey: values["api-key"] === undefined ? undefined : String(values["api-key"])});
    process.stdout.write(`${outcome.created ? "Created" : "Updated"} ${outcome.email} (${outcome.uid}): role ${outcome.role}.\n`);
    if (outcome.created && !outcome.resetEmailSent) {
      process.stdout.write("They have no usable password yet. Send a reset link from the Authentication page of the console, or rerun with --api-key.\n");
    }
    process.stdout.write("The role applies after their next sign-in, or within an hour.\n");
  });
}
