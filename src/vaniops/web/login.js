import { authConfig, safeNext, signIn, signOut } from "/static/auth.js";

const query = new URLSearchParams(location.search);
if (query.get("signout")) signOut();
const form = document.getElementById("signin");
const failure = document.getElementById("signin-error");
const button = document.getElementById("signin-button");
const show = (message) => { failure.textContent = message; failure.hidden = !message; };

if (!(await authConfig()).firebase) {
  show("Sign-in is not set up on this server. Use the link you were given.");
  button.disabled = true;
}
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  if (!email || !password) { show("Enter your email and password."); return; }
  show("");
  button.disabled = true;
  try {
    await signIn(email, password);
    location.replace(safeNext(query.get("next")));
  } catch (error) {
    show(error.message);
    button.disabled = false;
  }
});
