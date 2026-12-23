// Sign-in for the web pages. Talks to Google's Identity Toolkit REST API directly, so no SDK is needed.
// The session lives in sessionStorage: it ends with the tab and is never written to a URL.
const KEY = "vaniops.session";
const MARGIN_MS = 60_000;

const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? "null"); } catch { return null; } };
const write = (value) => {
  try { if (value) sessionStorage.setItem(KEY, JSON.stringify(value)); else sessionStorage.removeItem(KEY); } catch { /* private mode */ }
};

const SHARED = "vaniops.shared";
let shared;

/**
 * The shared token from a link such as /demo#token=... . The part after "#" is never sent to the server, so it
 * stays out of access logs; it is then kept for this tab and removed from the address bar.
 */
export function sharedToken() {
  if (shared !== undefined) return shared;
  // Not URLSearchParams: it reads "+" as a space, and a base64 token may contain one.
  let fromLink = /(?:^|&)token=([^&]*)/.exec(location.hash.slice(1))?.[1];
  try { fromLink = fromLink && decodeURIComponent(fromLink); } catch { /* use it as typed */ }
  if (fromLink) {
    shared = fromLink;
    try { sessionStorage.setItem(SHARED, fromLink); } catch { /* private mode */ }
    history.replaceState(null, "", location.pathname + location.search);
  } else {
    try { shared = sessionStorage.getItem(SHARED); } catch { shared = null; }
  }
  return shared;
}

let configPromise;
/**
 * What the server accepts: { firebase: { apiKey, projectId } | null, shared_token: boolean }.
 * A failed fetch is not remembered, so the next call asks again instead of treating the server as having no sign-in.
 */
export function authConfig() {
  configPromise ??= fetch("/config.json").then((response) => {
    if (!response.ok) throw new Error(`config ${response.status}`);
    return response.json();
  }).then((body) => body.auth).catch(() => {
    configPromise = undefined;
    return { firebase: null, shared_token: true };
  });
  return configPromise;
}

const messages = {
  EMAIL_NOT_FOUND: "Wrong email or password.",
  INVALID_PASSWORD: "Wrong email or password.",
  INVALID_LOGIN_CREDENTIALS: "Wrong email or password.",
  INVALID_EMAIL: "Enter a valid email address.",
  USER_DISABLED: "This account has been disabled. Ask an administrator.",
  TOO_MANY_ATTEMPTS_TRY_LATER: "Too many attempts. Wait a few minutes and try again.",
};
const friendly = (code) => messages[String(code ?? "").split(" ")[0]] ?? "Could not sign in. Try again.";

function remember(data, email) {
  const expiresIn = Number(data.expiresIn ?? data.expires_in ?? 3600);
  write({
    idToken: data.idToken ?? data.id_token,
    refreshToken: data.refreshToken ?? data.refresh_token,
    expiresAt: Date.now() + expiresIn * 1000,
    email: data.email ?? email ?? read()?.email ?? "",
  });
}

export async function signIn(email, password) {
  const { firebase } = await authConfig();
  if (!firebase) throw new Error("Sign-in is not set up on this server.");
  let response;
  try {
    response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebase.apiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
  } catch { throw new Error("Could not reach the sign-in service. Check your connection."); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(friendly(data.error?.message));
  remember(data, email);
}

export function signOut() {
  write(null);
  shared = null;
  try { sessionStorage.removeItem(SHARED); } catch { /* private mode */ }
}
export const signedInUser = () => { const session = read(); return session ? { email: session.email } : null; };

async function refresh(session) {
  const { firebase } = await authConfig();
  if (!firebase || !session.refreshToken) return null;
  try {
    const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(firebase.apiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: session.refreshToken }),
    });
    if (!response.ok) {
      // 400 and 401 mean the refresh token is no longer valid (expired, revoked, account disabled): sign out.
      // Anything else (a busy server, a brief outage) says nothing about the sign-in, so keep it while the token lasts.
      if (response.status === 400 || response.status === 401) { write(null); return null; }
      return session.expiresAt > Date.now() ? session.idToken : null;
    }
    remember(await response.json(), session.email);
    return read()?.idToken ?? null;
  } catch { return session.idToken; } // offline for a moment: try the current token
}

/** A token for the server: the signed-in user's, renewed shortly before it expires. Null when not signed in. */
export async function authToken() {
  const session = read();
  if (!session) return null;
  if (session.expiresAt - Date.now() > MARGIN_MS) return session.idToken;
  return refresh(session);
}

/**
 * Pages that need a signed-in user call this first. A link with #token= (the shared token) and servers without
 * sign-in pass straight through; otherwise the visitor is sent to the sign-in page and brought back afterwards.
 */
export async function requireSignIn() {
  const { firebase } = await authConfig();
  if (!firebase || sharedToken() || await authToken()) return;
  location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
  await new Promise(() => {}); // stay put while the browser navigates
}

/**
 * Only places on this site are valid to return to. The address is parsed the way the browser will parse it, so
 * tricks such as "/<tab>/evil.example" or "/\\evil.example" (which become "//evil.example") are caught.
 */
export function safeNext(value) {
  if (typeof value !== "string" || value.length > 2000) return "/voice";
  let target;
  try { target = new URL(value, location.origin); } catch { return "/voice"; }
  // "/.//host" resolves to the path "//host", which location.assign would read as another site.
  if (target.origin !== location.origin || target.pathname.startsWith("//") || target.pathname.startsWith("/login")) return "/voice";
  return target.pathname + target.search;
}
