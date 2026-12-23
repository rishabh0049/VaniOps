import assert from "node:assert/strict";
import test from "node:test";
import { accessToken, setRole, type RoleRequest } from "../../scripts/node/set-role.js";

interface Call { url: string; body: Record<string, unknown>; headers: Record<string, string> }

function fakeApi(users: Record<string, string>, fail: Record<string, number> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({url, body, headers: init.headers as Record<string, string>});
    const name = new URL(url).pathname.split("/").pop()!;
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), {status});
    if (fail[name]) return reply({error: {message: "PERMISSION_DENIED"}}, fail[name]);
    if (name === "accounts:lookup") {
      const uid = users[(body.email as string[])[0]];
      return reply(uid ? {users: [{localId: uid}]} : {});
    }
    if (name === "accounts") { users[String(body.email)] = "new-uid"; return reply({localId: "new-uid"}); }
    return reply({});
  }) as unknown as typeof fetch;
  return {calls, fetchImpl};
}
const base = (api: ReturnType<typeof fakeApi>, extra: Partial<RoleRequest> = {}): RoleRequest =>
  ({project: "plant-prod", email: "Asha@Plant.example", role: "supervisor", token: "tok", fetchImpl: api.fetchImpl, ...extra});

test("an existing account gets its role as a custom claim", async () => {
  const api = fakeApi({"asha@plant.example": "u-1"});
  const outcome = await setRole(base(api));
  assert.deepEqual(outcome, {email: "asha@plant.example", uid: "u-1", role: "supervisor", created: false, resetEmailSent: false});
  assert.equal(api.calls.length, 2);
  assert.match(api.calls[0].url, /\/v1\/projects\/plant-prod\/accounts:lookup$/);
  assert.deepEqual(api.calls[0].body, {email: ["asha@plant.example"]});
  assert.match(api.calls[1].url, /accounts:update$/);
  assert.deepEqual(api.calls[1].body, {localId: "u-1", customAttributes: JSON.stringify({role: "supervisor"})});
  assert.equal(api.calls[1].headers.Authorization, "Bearer tok");
  assert.equal(api.calls[1].headers["x-goog-user-project"], "plant-prod");
});

test("role none removes access by clearing the claim", async () => {
  const api = fakeApi({"asha@plant.example": "u-1"});
  await setRole(base(api, {role: "none"}));
  assert.equal(api.calls[1].body.customAttributes, "{}");
});

test("a missing account is only created when asked, with a random password nobody sees", async () => {
  const none = fakeApi({});
  await assert.rejects(setRole(base(none)), /No account for asha@plant.example\. Add --create/);
  assert.equal(none.calls.length, 1);

  const api = fakeApi({});
  const outcome = await setRole(base(api, {create: true, name: "Asha Rao", apiKey: "AIzaWebKey"}));
  assert.deepEqual([outcome.created, outcome.uid, outcome.resetEmailSent], [true, "new-uid", true]);
  const [, create, reset, update] = api.calls;
  assert.match(create.url, /\/v1\/projects\/plant-prod\/accounts$/);
  assert.equal(create.body.displayName, "Asha Rao");
  assert.equal(create.body.emailVerified, true);
  assert.ok(String(create.body.password).length >= 24);
  assert.match(reset.url, /accounts:sendOobCode\?key=AIzaWebKey$/);
  assert.deepEqual(reset.body, {requestType: "PASSWORD_RESET", email: "asha@plant.example"});
  assert.equal(reset.headers.Authorization, undefined); // the web key is the credential for this call, not the admin token
  assert.deepEqual(update.body, {localId: "new-uid", customAttributes: JSON.stringify({role: "supervisor"})});

  const quiet = fakeApi({});
  assert.equal((await setRole(base(quiet, {create: true}))).resetEmailSent, false);
});

test("bad input is refused before any network call", async () => {
  const api = fakeApi({});
  await assert.rejects(setRole(base(api, {email: "not-an-email"})), /not an email address/);
  await assert.rejects(setRole(base(api, {role: "owner"})), /role must be worker, supervisor, admin or none/);
  await assert.rejects(setRole(base(api, {role: "toString"})), /role must be/);
  await assert.rejects(setRole(base(api, {project: "Bad Project!"})), /not a valid project id/);
  assert.equal(api.calls.length, 0);
});

test("API failures surface the reason and stop", async () => {
  const api = fakeApi({"asha@plant.example": "u-1"}, {"accounts:update": 403});
  await assert.rejects(setRole(base(api)), /accounts:update failed \(403\): PERMISSION_DENIED/);
  const lookupDown = fakeApi({}, {"accounts:lookup": 500});
  await assert.rejects(setRole(base(lookupDown, {create: true})), /accounts:lookup failed \(500\)/);
  assert.equal(lookupDown.calls.length, 1);
});

test("the access token comes from the environment first, then gcloud", async () => {
  assert.equal(await accessToken({ACCESS_TOKEN: " abc \n"}, async () => { throw new Error("must not run"); }), "abc");
  assert.equal(await accessToken({}, async (file, args) => { assert.deepEqual([file, ...args], ["gcloud", "auth", "print-access-token"]); return {stdout: "ya29.token\n"}; }), "ya29.token");
  await assert.rejects(accessToken({}, async () => ({stdout: "\n"})), /gcloud returned no access token/);
});
