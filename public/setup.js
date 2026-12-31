const id = location.pathname.split("/")[2] ?? "";
const call = (method, action = "", body) => send(method, `/api/setups/${id}${action}`, body, `/login?next=/setup/${id}`);
let setup = null;

function render(s) {
  setup = s;
  $("login").textContent = s.login;
  show("who");
  loading(false);
  show("status", false);
  if (s.state !== "pending") return finished(s);

  $("repo").textContent = s.repo;
  $("client").textContent = s.client;
  $("code").textContent = $("codeAgain").textContent = s.code;
  const ready = s.access && s.installed;
  show("install", !ready);
  show("approve", ready);
  if (ready) {
    $("schedules").replaceChildren(...s.schedules.map(scheduleRow));
    renderAlerts(s);
  }
  show("detail");
}

function scheduleRow(s) {
  return el("li", {},
    el("div", {}, el("b", { textContent: s.name }), el("span", { textContent: `${s.workflow} on ${s.ref}` })),
    el("div", {}, el("b", { textContent: scheduleWords(s) }), el("span", { textContent: `First start: ${when(s.next)}${yours(s.timezone)}` })),
    ...(s.replaces ? [el("div", { className: "note", textContent: "Replaces your job with the same name." })] : []),
  );
}

function renderAlerts({ alertsNow: now, alertsProposed: proposed }) {
  $("alertsNow").textContent = now
    ? `Alerts for this repository go to ${now}, and that won't change unless you paste a new webhook URL.${proposed ? " We'll ignore the one the agent sent." : ""}`
    : proposed
    ? `The agent sent a ${proposed.service} webhook ending in ${proposed.ending}. Alerts will go there, with job names and links to runs. Paste your own if you don't recognise it.`
    : "If a job doesn't start, or fails, we'll tell you here. You can leave this empty and add it later. Until then, we only email the last person who saved a job, at most once a day. If you approve this, that's you.";
  $("urlLabel").textContent = "Slack or Discord webhook URL (optional)";
}

function finished({ state, results = [], repo, asked = true }) {
  show("detail", false);
  const failed = results.filter((r) => r.error);
  if (state === "rejected") {
    $("doneTitle").textContent = "Rejected";
    $("doneText").textContent = "Nothing was created, and the agent didn't get a key.";
  } else {
    $("doneTitle").textContent = failed.length ? (failed.length === results.length ? "Approved, but no jobs were saved" : "Approved, with some problems") : "Approved";
    $("doneText").textContent = failed.length
      ? "Tell your agent. It has the reasons and a key, so it can fix these without asking you again."
      : "Now tell your agent that you've approved, so it can finish.";
  }
  $("results").replaceChildren(...results.map((r) =>
    el("li", {}, el("b", { textContent: r.name }), r.error ? el("div", { className: "bad", textContent: `Not saved. ${r.error}` }) : ` starts ${when(r.next)}`),
  ));
  $("toApp").href = `/app#${repo ?? setup.repo}`;
  show("toApp", state === "approved");
  show("done");
  if (state === "approved") askHeard(repo ?? setup.repo, asked);
  $("doneTitle").focus();
}

async function load() {
  try {
    render(await call("GET"));
  } catch (e) {
    show("detail", false);
    loading(false);
    sayError("status", e);
  }
}

/** Runs something that decides the setup. The other button is off until it's done. */
async function decide(action, body) {
  const [button, other, words] = action === "/approve" ? [$("yes"), $("no"), "Setting up…"] : [$("no"), $("yes"), "Rejecting…"];
  if (button.ariaBusy === "true") return;
  other.disabled = true;
  $("result").textContent = "";
  try {
    finished(await busy(button, words, () => call("POST", action, body)));
  } catch (e) {
    sayError("result", e);
  }
  other.disabled = false;
}

$("approve").addEventListener("submit", (event) => {
  event.preventDefault();
  decide("/approve", { url: $("url").value });
});
$("no").addEventListener("click", () => decide("/reject"));
$("again").addEventListener("click", () => busy($("again"), "Checking…", load));
// GitHub sends people to /app after installing. app.js uses this to bring them back.
$("installLink").addEventListener("click", () => localStorage.setItem("setup", JSON.stringify({ id, at: Date.now() })));

if (/^[0-9a-f]{64}$/.test(id)) load();
else loading(false), say("status", "This link is incomplete. Copy the whole link from your agent.", true);
