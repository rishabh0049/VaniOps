import { authToken, requireSignIn } from "./auth.js";
import { params } from "./voice.js";

const escapePath = encodeURIComponent;
const text = (id, content) => { document.getElementById(id).textContent = content; };
const item = (tag, content, className = "") => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = content;
  return node;
};
const ms = (value) => value == null ? "-" : `${Math.round(value)} ms`;

export function apiClient(token) {
  return async (path, body) => {
    const options = { headers: {} };
    const bearer = token ?? await authToken();
    if (bearer) options.headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) {
      options.method = "POST";
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch(path, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || `Request failed (${response.status})`);
    return data;
  };
}

export function renderLatency(root, m) {
  const rows = [
    ["First playback", m.ttfa_client_ms == null ? "-" : ms(m.ttfa_client_ms)],
    ["First gateway audio", ms(m.ttfa_gateway_ms)],
    ["Substantive audio", ms(m.ttfa_substantive_ms)],
    ["VAD wait", ms(m.vad_wait_ms)],
    ["Our overhead", ms(m.ovh_ms)],
    ["Tools", ms(m.tool_ms)],
    ["Session p50 / p95", `${ms(m.session_p50_ms)} / ${ms(m.session_p95_ms)}`],
    ["Backend / region", [m.backend, m.region].filter(Boolean).join(" / ") || "-"],
  ];
  if (m.usage) {
    rows.push(["Tokens", m.usage.total ?? "-"]);
    rows.push([m.backend === "fake" ? "Simulated cost" : "Turn cost", m.cost_usd == null ? "-" :
      `$${m.cost_usd.toFixed(5)}${m.cost_inr == null ? "" : ` · ₹${m.cost_inr.toFixed(3)}`}`]);
  }
  root.replaceChildren(...rows.map(([label, value]) => {
    const span = item("span", label + " ");
    span.append(item("b", value));
    return span;
  }));
}

export function renderReceipt(root, receipt) {
  const verified = receipt.status === "verified";
  const chip = item("span", `${verified ? "✓" : "⚠"} ${receipt.entity}`, `chip ${verified ? "ok" : "warn"}`);
  chip.title = verified ? `Verified · ${receipt.source_id || receipt.kind}` : "No source verified";
  chip.setAttribute("aria-label", `${receipt.entity}: ${chip.title}`);
  nodeTurn(root, receipt.turn_id);
  root.append(chip);
}

function nodeTurn(root, turnId) {
  if (root.dataset.turn !== String(turnId)) {
    root.replaceChildren();
    root.dataset.turn = String(turnId);
  }
}

export class Supervisor {
  constructor(api, { live = false } = {}) {
    this.api = api;
    this.live = live;
    this.seq = 0;
    this.session = null;
    this.asset = null;
    this.gate = {};
    this.gateRevision = 0;
    this.citations = new Set();
    document.getElementById("issue-permit").addEventListener("submit", (event) => {
      event.preventDefault();
      this.action(async () => {
        const data = await this.api("/api/permits", {
          asset_id: this.asset, session_id: this.session,
          issued_by: document.getElementById("issuer").value,
          loto_key_no: document.getElementById("loto-key").value,
        });
        this.renderGate({ ...this.gate, permit: data });
      });
    });
    document.getElementById("revoke-permit").addEventListener("click", () =>
      this.action(async () => {
        const data = await this.api(`/api/permits/${escapePath(this.asset)}/revoke`, {
          session_id: this.session, by: document.getElementById("issuer").value,
        });
        this.renderGate({ ...this.gate, permit: data });
      }));
    this.renderGate({});
  }

  async action(fn) {
    try { await fn(); text("supervisor-status", ""); }
    catch (error) { text("supervisor-status", error.message); }
  }

  choose(session, asset = null) {
    if (session === this.session && session !== null) return;
    this.session = session;
    this.asset = asset;
    this.primaryBearing = null;
    this.seq = 0;
    this.citations.clear();
    this.renderGate({});
    delete document.getElementById("work-order").dataset.number;
    text("work-order", "No work order");
    text("stock", "");
    document.getElementById("flags").replaceChildren();
    text("ledger", "");
    text("duplicate", "");
    text("refusal", "");
    text("supervisor-status", "");
    text("supervisor-context", "");
    document.getElementById("sources").replaceChildren();
    if (!this.live) {
      for (const id of ["audit-transcript", "receipts"]) document.getElementById(id).replaceChildren();
      renderLatency(document.getElementById("latency"), {});
    }
  }

  renderGate(gate) {
    this.gateRevision++;
    this.gate = gate;
    const { ack = {}, permit = {}, reserve = {} } = gate;
    const data = [
      ["gate-a", "A · Isolation acknowledgement", ack.status || "none", ack.reply_text, ack.at],
      ["gate-b", "B · Mock permit", permit.status || "NONE", permit.permit_no,
       permit.loto_key_no, permit.issued_by, permit.expires_at],
      ["gate-c", "C · Read-back approval", reserve.status || "none", reserve.part_code],
    ];
    for (const [id, label, status, ...detail] of data) {
      const node = document.getElementById(id);
      const ok = ["affirmed", "consumed", "ACTIVE"].includes(status);
      node.dataset.status = status;
      node.className = `chip ${ok ? "ok" : "warn"}`;
      node.textContent = [`${label} · ${status}`, ...detail.filter(Boolean)].join(" · ");
    }
    document.getElementById("issue-button").disabled = !this.session || !this.asset;
    document.getElementById("revoke-permit").disabled = !this.session || permit.status !== "ACTIVE";
  }

  async poll() {
    const session = this.session;
    if (!session) return;
    const sid = escapePath(session);
    const gateRevision = this.gateRevision;
    const [record, timeline] = await Promise.all([
      this.api(`/api/sessions/${sid}`),
      this.api(`/api/sessions/${sid}/events?after_seq=${this.seq}`),
    ]);
    if (this.session !== session) return;
    this.asset = record.asset_id;
    text("supervisor-context", [record.asset_id, record.status, record.stage].filter(Boolean).join(" · "));
    if (this.gateRevision === gateRevision) this.renderGate(record.gate);
    for (const event of timeline.events) {
      if (event.seq <= this.seq) continue;
      this.applyEvent(event);
      this.seq = event.seq;
    }
    const [sources, spares, flags] = await Promise.all([
      this.citations.size
        ? this.api(`/api/knowledge/sentences?ids=${escapePath([...this.citations].join(","))}&session=${sid}`)
        : { sentences: [] },
      this.api("/api/spares"),
      this.api("/api/flags"),
    ]);
    if (this.session !== session) return;
    const primary = this.primaryBearing || this.gate.reserve?.part_code;
    if (primary) {
      const spare = spares.spares.find((row) => row.part_code === primary);
      if (spare) text("stock", `${spare.part_code} · bin ${spare.bin} · ${spare.available} available · ${spare.reserved} reserved`);
    } else {
      text("stock", spares.spares.map((row) => `${row.part_code} · ${row.bin} · ${row.available} available`).join(" | "));
    }
    document.getElementById("sources").replaceChildren(...sources.sentences.map((source) => {
      const card = item("article", "", "citation");
      card.dataset.sentenceId = source.sentence_id;
      card.append(item("strong", `✓ ${source.sentence_id}`), item("p", source.status ? `${source.status} · ${source.text}` : source.text));
      return card;
    }));
    const ownFlags = flags.flags.filter((flag) => flag.session_id === session);
    document.getElementById("flags").replaceChildren(...ownFlags.map((flag) => {
      const node = item("div", "", "row");
      node.append(item("span", `${flag.severity} · ${flag.reason}`));
      const button = item("button", flag.status === "acked" ? "Acknowledged" : "Acknowledge");
      button.disabled = flag.status === "acked";
      button.addEventListener("click", () => this.action(async () => {
        await this.api(`/api/flags/${escapePath(flag.flag_id)}/ack`, {});
        await this.poll();
      }));
      node.append(button);
      return node;
    }));
  }

  applyEvent({ type, data }) {
    if (type === "sources.cited") {
      for (const id of data.accepted || []) this.citations.add(id);
    } else if (type === "transcript.agent" || (type === "transcript.user" && data.final)) {
      if (!this.live) document.getElementById("audit-transcript").append(item("p", data.text, type.endsWith("user") ? "user" : "agent"));
    } else if (type === "tool.called" && data.name === "open_work_order" && !document.getElementById("work-order").dataset.number) {
      text("work-order", "Reserving…");
    } else if (type === "tool.result" && data.name === "open_work_order" && !data.success) {
      if (!document.getElementById("work-order").dataset.number) text("work-order", "No work order");
    } else if (type === "tool.result" && data.name === "request_confirmation" && data.code === "PREREQUISITE_MISSING") {
      text("refusal", "Earlier approvals are required");
    } else if (type === "ledger.updated") {
      text("ledger", "✓ Ledger updated");
    } else if (type === "work_order.created") {
      const card = document.getElementById("work-order");
      card.dataset.number = data.wo_no;
      card.textContent = `${data.wo_no} created · ${data.part_code} · bin ${data.bin}`;
      text("refusal", "");
    } else if (type === "work_order.duplicate_ignored") {
      text("duplicate", `Duplicate request ignored ×${data.count}`);
    } else if (type === "guard.failed") {
      text("refusal", data.code === "PERMIT_NOT_ACTIVE" ? "Mock permit required" : data.code);
    } else if (!this.live && type === "metrics.turn") {
      renderLatency(document.getElementById("latency"), data);
    } else if (!this.live && type.startsWith("grounding.")) {
      renderReceipt(document.getElementById("receipts"), { ...data, status: type.split(".")[1] });
    }
  }
}

export async function pollSupervisor(supervisor, extra = async () => {}) {
  let interval = 1000;
  try { interval = (await supervisor.api("/api/demo/config")).poll_interval_ms; }
  catch (error) { text("supervisor-status", error.message); }
  const tick = async () => {
    if (!document.hidden) {
      try { await Promise.all([supervisor.poll(), extra()]); }
      catch (error) { text("supervisor-status", error.message); }
    }
    setTimeout(tick, interval);
  };
  await tick();
}

if (location.pathname === "/supervisor") {
  await requireSignIn();
  const api = apiClient(params().token);
  // A signed-in supervisor is recorded under their own name; show it instead of asking for a typed one.
  api("/api/whoami").then(({ name, via }) => {
    const issuer = document.getElementById("issuer");
    if (via === "firebase" && issuer) { issuer.value = name; issuer.readOnly = true; }
  }).catch(() => {});
  const supervisor = new Supervisor(api);
  const select = document.getElementById("session-select");
  const initial = new URLSearchParams(location.search).get("session");
  if (initial) supervisor.choose(initial);
  select.addEventListener("change", () => supervisor.choose(select.value || null));
  pollSupervisor(supervisor, async () => {
    const { sessions } = await api("/api/sessions");
    select.replaceChildren(new Option("Select a session", ""), ...sessions.map((row) =>
      new Option(`${row.asset_id} · ${row.session_id}`, row.session_id)));
    if (supervisor.session) select.value = supervisor.session;
  });
}
