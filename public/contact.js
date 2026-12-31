const form = document.getElementById("contact");
const problem = document.getElementById("problem");
const button = form.querySelector("button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  button.ariaBusy = "true";
  button.textContent = "Sending…";
  problem.textContent = "";
  const fields = Object.fromEntries(new FormData(form));
  delete fields._next; // Only for the version without JavaScript.
  try {
    const res = await fetch(form.action, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(fields),
      signal: AbortSignal.timeout(15_000),
    });
    const result = await res.json();
    if (!result.ok) throw new Error(result.errors?.[0]?.message ?? result.error?.message);
    form.parentElement.classList.add("sent");
    document.getElementById("sent").focus();
  } catch (error) {
    // fetch's own errors, such as a lost connection, aren't written for visitors.
    const known = error.constructor === Error && error.message;
    problem.textContent = `${known ? `${error.message.replace(/\.$/, "")}.` : "Your message didn't send."} Try again, or email hello@tockodile.com.`;
  }
  button.disabled = false;
  button.ariaBusy = null;
  button.textContent = "Send message";
});
