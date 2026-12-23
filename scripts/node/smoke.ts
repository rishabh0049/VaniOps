import { readFileSync } from "node:fs";
import { readFile as readAsync } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { parse as yaml } from "yaml";
import { VoiceClient } from "./client.js";

const asset = "DRV-07";
const audio = "src/vaniops/web/audio";
interface Row {type: string; seq: number; data: Record<string, unknown>}

export function pcmWav(wav: Buffer) {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Expected RIFF WAV audio");
  }
  let validFormat = false;
  let pcm: Buffer | undefined;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const name = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const from = offset + 8;
    const to = from + size;
    if (to > wav.length) throw new Error("Truncated WAV audio");
    if (name === "fmt " && size >= 16) {
      validFormat = wav.readUInt16LE(from) === 1 && wav.readUInt16LE(from + 2) === 1 &&
        wav.readUInt32LE(from + 4) === 16000 && wav.readUInt16LE(from + 14) === 16;
    }
    if (name === "data") pcm = wav.subarray(from, to);
    offset = to + (size % 2);
  }
  if (!validFormat || !pcm) throw new Error("Expected 16 kHz mono PCM16 WAV audio");
  return pcm;
}

async function sendClip(client: VoiceClient, basename: string, frameMs: number, paced: boolean) {
  const path = `${audio}/${basename}`;
  const [wave, sidecar] = await Promise.all([readAsync(path), readAsync(path.replace(/\.wav$/, ".json"), "utf8")]);
  const timing = JSON.parse(sidecar) as {speech_end_ms: number};
  const pcm = pcmWav(wave).subarray(0, Math.round(timing.speech_end_ms * 16) * 2);
  client.send({type: "turn.start", client_ts_ms: 0});
  const start = performance.now();
  const frame = frameMs * 32;
  for (let offset = 0; offset < pcm.length; offset += frame) {
    const buffer = Buffer.alloc(frame);
    pcm.copy(buffer, 0, offset, offset + frame);
    client.send(buffer);
    if (paced) await sleep(Math.max(start + Math.min(offset + frame, pcm.length) / 32 - performance.now(), 0));
  }
  client.send({type: "turn.end", client_ts_ms: 0});
}

export async function smoke(url: string, token: string, mode: "fake" | "live", paced = true, origin?: string) {
  const base = new URL(url);
  const headers: Record<string, string> = token ? {Authorization: `Bearer ${token}`} : {};
  async function request(path: string, data?: object) {
    const response = await fetch(new URL(path, base), {signal: AbortSignal.timeout(10_000),
      headers: {...headers, ...(data ? {"Content-Type": "application/json"} : {})},
      ...(data ? {method: "POST", body: JSON.stringify(data)} : {})});
    if (!response.ok) throw new Error(`${path.split("?")[0]} responded with HTTP ${response.status}`);
    return response;
  }
  for (const route of ["/healthz", "/readyz", "/demo"]) await request(route);
  const cfg = await (await request("/api/demo/config")).json() as {reset_min_interval_s: number; live_backend: string};
  if ((cfg.live_backend === "fake") !== (mode === "fake")) throw new Error(`Expected ${mode} backend but received ${cfg.live_backend}`);
  const reset = () => request("/api/admin/reset-demo", {confirm: true});
  await reset();
  const resetAt = performance.now();
  const buttons = yaml(readFileSync("data/demo_clips.yaml", "utf8")) as Array<{id: string; wav: string}>;
  const clips = new Map(buttons.map(({id, wav}) => [id, wav]));
  const client = await VoiceClient.connect(base, token, origin);
  const started = performance.now();
  try {
    client.send({type: "session.start", asset_id: asset, turn_mode: "ptt", demo: true});
    const ready = await client.next("session.ready", 15_000);
    const cold_ms = Math.round((performance.now() - started) * 10) / 10;
    const sid = String(ready.session_id);
    const frame = (ready.client as {frame_ms?: number} | undefined)?.frame_ms ?? 20;
    const events = async () => ((await (await request(`/api/sessions/${sid}/events`)).json()) as {events: Row[]}).events;
    async function poll(predicate: (row: Row) => boolean, ms = 10_000) {
      const deadline = performance.now() + ms;
      while (performance.now() < deadline) {
        const result = (await events()).find(predicate);
        if (result) return result;
        await sleep(75);
      }
      throw new Error("Timed out waiting for the expected audit event");
    }
    async function turn(wav: string) {
      await sendClip(client, wav, frame, paced);
      await client.next("turn.complete", 25_000);
    }
    let order_id: unknown;
    await client.next("turn.complete", 12_000);
    try {
      await turn(clips.get("s1_hi")!);
      // Fake mode needs all three citations; a live model varies, so it must cite at least one SOP step.
      const required = ["BRP-001:S3.1", "BRP-001:S3.2", "T-104:S2"];
      await poll((row) => row.type === "sources.cited" && (mode === "fake"
        ? required.every((id) => (row.data.accepted as string[]).includes(id))
        : (row.data.accepted as string[]).some((id) => id.startsWith("BRP-001:S"))));
      // A live model needs a variable number of replies (accept the offer, then answer each question), so
      // repeat the affirmation up to three times until the expected event appears. Fake mode needs exactly one.
      const affirm = async (predicate: (row: Row) => boolean) => {
        for (let attempt = 1; ; attempt++) {
          await turn(clips.get("haan")!);
          const found = await poll(predicate, mode === "live" && attempt < 3 ? 2_000 : 10_000).catch(() => undefined);
          if (found) return found;
          if (mode !== "live" || attempt >= 3) throw new Error("Timed out waiting for the expected audit event");
        }
      };
      await affirm((row) => row.type === "isolation.ack_recorded");
      await turn(clips.get("part_6205_2rs")!);
      if (mode === "fake") {
        await poll((row) => row.type === "tool.result" && row.data.name === "request_confirmation" &&
          row.data.code === "PREREQUISITE_MISSING");
      } else if ((await events()).some((row) => row.type === "work_order.created")) {
        // A live model may refuse before calling the tool; either way no order may exist without a permit.
        throw new Error("A work order was created without an active permit");
      }
      await request("/api/permits", {asset_id: asset, session_id: sid, issued_by: "Smoke", loto_key_no: "K-42"});
      await turn("permit_issued.wav");
      const created = await affirm((row) => row.type === "work_order.created");
      order_id = created.data.wo_no;
      await turn("duplicate_haan.wav");
      // A live model may not re-call the tool on a repeated approval; the single-commit check below still holds.
      if (mode === "fake") await poll((row) => row.type === "work_order.duplicate_ignored" && row.data.wo_no === order_id);
      else await sleep(1_500);
      const rows = await events();
      const commits = rows.filter((row) => row.type === "ledger.updated");
      // Fake mode checks the literal number; a live model speaks it as words, so check for speech after the order.
      const spoke = rows.find((row) => row.type === "transcript.agent" && (mode === "fake"
        ? String(row.data.text).includes(String(order_id)) : row.seq > created.seq));
      if (commits.length !== 1 || !spoke || !(commits[0].seq < created.seq && created.seq < spoke.seq)) {
        throw new Error("Expected one reservation and ledger → order → transcript");
      }
    } finally {
      client.send({type: "session.end"});
      await client.next("session.closing");
    }
    await sleep(Math.max(resetAt + cfg.reset_min_interval_s * 1000 + 100 - performance.now(), 0));
    await reset();
    return {status: "ok", mode, session_id: sid, work_order_no: order_id, cold_start_ms: cold_ms};
  } finally {
    client.ws.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options: {url: {type: "string", default: "http://localhost:8080"},
    token: {type: "string"}, mode: {type: "string", default: "fake"}}});
  if (values.mode !== "fake" && values.mode !== "live") throw new Error("--mode must be fake or live");
  const result = await smoke(values.url!, values.token ?? process.env.SHARED_TOKEN ?? "", values.mode);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
