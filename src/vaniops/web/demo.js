import { VoiceClient, bindVoiceUi, params } from "./voice.js";
import { Supervisor, apiClient, pollSupervisor, renderLatency, renderReceipt } from "./supervisor.js";

const $ = (id) => document.getElementById(id);
const status = (message) => { $("demo-status").textContent = message; };
const options = params();
const client = new VoiceClient({ ...options, demo: true });
const api = apiClient(options.token);
const supervisor = new Supervisor(api, { live: true });
const buttons = $("clips");
let sending = false;
let resetting = false;
let latency = {};
const playbackTimes = new Map();
bindVoiceUi(client, document);

function updateButtons() {
  for (const button of buttons.querySelectorAll("button")) {
    button.disabled = sending || resetting || !client.sessionId || client.state === "connecting";
  }
  $("reset-demo").disabled = resetting;
}

async function loadButtons() {
  try {
    const { clips } = await api("/api/demo/clips");
    const steps = [
      ...clips,
      { id: "permit_issued", label: "Permit issued", wav: "permit_issued.wav" },
      { id: "duplicate_haan", label: "Repeat approval", wav: "duplicate_haan.wav" },
    ];
    for (const { id, label, wav } of steps) {
      const button = document.createElement("button");
      button.dataset.clip = id;
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", async () => {
        sending = true;
        updateButtons();
        status("");
        try { await client.playClipUrl(`/static/audio/${encodeURIComponent(wav)}`); }
        catch (error) { status(error.message); }
        finally { sending = false; updateButtons(); }
      });
      buttons.append(button);
    }
    updateButtons();
  } catch (error) { status(error.message); }
}

client.addEventListener("state", updateButtons);
client.addEventListener("metric", ({ detail }) => {
  if (detail.name !== "ttfa_client_ms" || !detail.turn_id) return;
  playbackTimes.set(detail.turn_id, detail.value);
  if (latency.turn_id === detail.turn_id) {
    latency.ttfa_client_ms = detail.value;
    renderLatency($("latency"), latency);
  }
});
client.addEventListener("message", ({ detail: m }) => {
  if (m.type === "session.ready") {
    if (!m.resumed) {
      $("receipts").replaceChildren();
      $("latency").textContent = "Waiting for a turn";
      latency = {};
      playbackTimes.clear();
    }
    supervisor.choose(m.session_id, m.asset.asset_id);
    supervisor.primaryBearing = m.asset.primary_bearing;
    updateButtons();
  } else if (m.type === "gate.state") {
    supervisor.renderGate(m);
  } else if (m.type === "session.closing" && !["max_duration_warning", "upstream_renewal"].includes(m.reason)) {
    supervisor.choose(null);
  } else if (m.type === "latency.turn") {
    latency = { ...m, ttfa_client_ms: playbackTimes.get(m.turn_id) };
    renderLatency($("latency"), latency);
  } else if (m.type === "receipt") {
    renderReceipt($("receipts"), m);
  }
});

$("reset-demo").addEventListener("click", async () => {
  resetting = true;
  updateButtons();
  try {
    const session = client.sessionId;
    // End the browser session so any already-armed challenges are discarded before a new run.
    if (session) client.stop();
    const { reset } = await api("/api/admin/reset-demo", { confirm: true, session_id: session });
    supervisor.choose(null);
    $("latency").textContent = "Waiting for a turn";
    $("receipts").replaceChildren();
    $("log").replaceChildren();
    $("session").textContent = "";
    status(`Demo reset. Restored ${reset.spares} stock entries.`);
  } catch (error) { status(error.message); }
  finally { resetting = false; updateButtons(); }
});

pollSupervisor(supervisor, async () => {
  const { remaining } = await api("/api/usage/today");
  $("remaining").textContent = remaining.audio_minutes == null ? "Demo minutes uncapped" :
    `${remaining.audio_minutes.toFixed(1)} demo minutes remaining`;
});
loadButtons();
client.prepare();

// The scripted model sends a placeholder tone instead of speech, so the browser reads its lines aloud.
const speech = window.speechSynthesis;
let spokenInParts = false;
function speak(text) {
  const line = new SpeechSynthesisUtterance(text);
  line.lang = "en-IN"; // the script is Hinglish in Latin letters
  speech.speak(line);
}
function speakReplies({ detail: m }) {
  if (m.type === "transcript" && m.role !== "user") {
    if (!m.final) { spokenInParts = true; speak(m.text); return; }
    if (!spokenInParts) speak(m.text);
    spokenInParts = false;
  } else if (m.type === "agent.interrupted" || m.type === "session.closing") {
    speech.cancel();
    spokenInParts = false;
  } else if (m.type === "turn.complete") {
    spokenInParts = false;
  }
}

// The public sandbox has no administrator, so offer no reset, and say what visitors are looking at.
api("/api/demo/config").then(({ sandbox, live_backend }) => {
  // It cannot understand speech either: an open mic would only leave the page waiting for a reply.
  if (live_backend === "fake") $("mute").hidden = true;
  if (live_backend === "fake" && speech) {
    client.silentReplies = true;
    client.addEventListener("message", speakReplies);
    buttons.addEventListener("click", () => speech.cancel());
    $("stop")?.addEventListener("click", () => speech.cancel());
  }
  if (!sandbox) return;
  $("reset-demo").hidden = true;
  status("Public demo, not AI: the assistant follows a fixed script, because this server holds no API key. Press Start, then play the clips in order. Its replies are read by your browser's voice. Clone the project to use your own key.");
}).catch(() => {});
