import { requireSignIn } from "/static/auth.js";

await requireSignIn(); // sends visitors to /login first when the server uses sign-in
const { VoiceClient, bindVoiceUi, params } = await import("/static/voice.js");

const p = params();
const client = new VoiceClient(p);
window.vaniClient = client;
bindVoiceUi(client, document);
client.prepare();
