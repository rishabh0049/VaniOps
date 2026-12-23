// Presentation only. Nothing here touches audio, sockets or workflow state.

// Mirror the voice state onto <body> so CSS can drive the four-dot visualizer.
const state = document.getElementById("state");
const apply = () => { document.body.dataset.voice = state?.dataset.state ?? "idle"; };
if (state) {
  apply();
  new MutationObserver(apply).observe(state, { attributes: true, attributeFilter: ["data-state"] });
}

// Keep navigation on the same query string (token, asset).
for (const link of document.querySelectorAll(".appbar nav a")) link.search = location.search;

// A signed-in user gets a sign-out link. The session lives only in this tab.
import("/static/auth.js").then(({ signedInUser }) => {
  const user = signedInUser();
  const nav = document.querySelector(".appbar nav");
  if (!user || !nav) return;
  const link = document.createElement("a");
  link.href = "/login?signout=1";
  link.textContent = "Sign out";
  link.title = user.email;
  nav.append(link);
}).catch(() => {});

// Material ripple: one short transform/opacity animation, removed when it ends.
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  document.addEventListener("pointerdown", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button, a.btn") : null;
    if (!target || target.disabled) return;
    const box = target.getBoundingClientRect();
    const size = Math.max(box.width, box.height) * 2;
    const dot = document.createElement("span");
    dot.className = "ripple";
    dot.style.width = dot.style.height = `${size}px`;
    dot.style.left = `${event.clientX - box.left - size / 2}px`;
    dot.style.top = `${event.clientY - box.top - size / 2}px`;
    target.append(dot);
    dot.addEventListener("animationend", () => dot.remove(), { once: true });
  });
}
