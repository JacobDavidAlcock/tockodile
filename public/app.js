// Back from installing the App on GitHub. If that was part of approving an agent's setup, carry on with it.
const waiting = JSON.parse(localStorage.getItem("setup") ?? "null");
if (waiting && new URLSearchParams(location.search).has("installation_id")) {
  localStorage.removeItem("setup");
  if (/^[0-9a-f]{64}$/.test(waiting.id) && Date.now() - waiting.at < 3_600_000) location.replace(`/setup/${waiting.id}`);
}

const MAX_JOBS = 20;
const GOOD = ["success", "skipped", "neutral"];
const RESULTS = { success: "Succeeded", failure: "Failed", cancelled: "Cancelled or ran out of time", timed_out: "Timed out", missed: "Didn’t start", lost: "Result not found", skipped: "Skipped", neutral: "Finished", startup_failure: "Failed to start" };

let current = null;
/** The name of the job being edited, or null when adding one. */
let editing = null;
/** The first load goes straight to GitHub's sign-in. After that, being signed out only shows a message. */
let loaded = false;
/** True while a button is asking "are you sure?", so that a refresh doesn't take it away. */
let asking = false;
/** The job someone pressed "Run now" on, to say how it ended. */
let watching = null;
/** Jobs whose history is open, and every run of theirs loaded so far, newest first. */
const openHistory = new Map();
/** With more repositories than this, there's a box to search them. */
const MANY_REPOS = 30;

const query = new URLSearchParams(location.search);
/** Back from asking an organisation's owner to approve the App. GitHub adds this to the address. */
const requested = query.get("setup_action") === "request";
const signIn = requested ? `/login?next=${encodeURIComponent("/app?setup_action=request")}` : "/login";
const call = (method, path, body) => send(method, `/api/repos${path}`, body, loaded ? null : signIn);

// ── What's happening with a job ──

const lastRun = (name) => current.runs.find((r) => r.schedule === name);
const everStarted = (test) => current.schedules.some((s) => test(s) && current.runs.some((r) => r.schedule === s.name && r.dispatched));
const github = (path) => `https://github.com/${current.name}/${path}`;
const minutesLate = (r) => (r.manual || !r.dispatched ? 0 : Math.floor((Date.parse(r.dispatched) - Date.parse(r.due)) / 60_000));

/** One of none, busy, late, good or bad, with a few words for it. */
function condition(r) {
  if (!r) return { is: "none", text: "Hasn’t run yet" };
  if (r.state === "running") return { is: "busy", text: "Started" };
  if (r.state === "pending") return r.error ? { is: "late", text: "Late, still trying" } : { is: "busy", text: "Starting" };
  return { is: GOOD.includes(r.conclusion) ? "good" : "bad", text: RESULTS[r.conclusion] ?? `Ended as “${r.conclusion}”` };
}

/** Says why a run went wrong and what to do about it, in plain words. */
function explain(r, s) {
  const e = r.error ?? "";
  if (r.state === "pending") return { why: `GitHub isn’t accepting it: “${e}”. We keep trying for about half an hour${current.alerts ? ", and message you if it doesn’t start" : ""}.` };
  if (r.conclusion === "missed") {
    // The server words the fix, so that alerts and this page say the same.
    if (r.fix) {
      const [on, open] = [github(`actions/workflows/${s.workflow}`), "Open it on GitHub"];
      const next =
        /workflow_dispatch' trigger/i.test(e) ? { fix: "change" }
        : /no ref found/i.test(e) ? { fix: "edit" }
        : /input/i.test(e) ? { link: ["Edit it on GitHub", editLink(s)] }
        : /said 404/.test(e) ? { link: ["Check the installation", "/install"] }
        : { link: [open, on] };
      return { why: `GitHub refused to start it. ${r.fix}.`, ...next };
    }
    if (/didn't respond|said 5|said 429|interrupted/.test(e)) {
      return r.manual
        ? { why: "GitHub didn’t answer properly, so it may or may not have started. Look on GitHub before you try again.", link: ["Look on GitHub", github(`actions/workflows/${s.workflow}`)] }
        : { why: "GitHub was having trouble. We tried for about half an hour, then stopped. You don’t need to change anything." };
    }
    return { why: `${e || "GitHub didn’t start it"}.` };
  }
  const log = r.url && ["See the log on GitHub", r.url];
  return {
    failure: { why: "It started, but a step in it failed.", link: log },
    startup_failure: { why: `GitHub couldn’t run ${s.workflow}. There may be a mistake in the file.`, link: log },
    cancelled: { why: "It was cancelled on GitHub, or it reached the time limit set in its workflow file.", link: log },
    timed_out: { why: "It ran for longer than its time limit, so GitHub stopped it.", link: log },
    lost: { why: "It started, but GitHub no longer has the result. The run may have been deleted.", link: log },
  }[r.conclusion] ?? { why: "It started, but didn’t finish normally.", link: log };
}

const editLink = (s) => github(`edit/${s.ref.split("/").map(encodeURIComponent).join("/")}/.github/workflows/${s.workflow}`);

// ── Drawing the page ──

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  svg.setAttribute("class", `icon ${name}`);
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

/** Buttons have ids, so that focus can go back to the same one after a redraw. */
function button(id, text, label, onclick) {
  const b = el("button", { id, className: "plain", type: "button", textContent: text, onclick });
  if (label) b.setAttribute("aria-label", label);
  return b;
}

/** A button that asks "are you sure?" before it does something. */
function twoStep(id, text, label, question, working, action) {
  let timer;
  const calm = () => {
    clearTimeout(timer);
    asking = false;
    b.textContent = text;
    b.classList.remove("sure");
    b.setAttribute("aria-label", label);
  };
  const b = button(id, text, label, async () => {
    if (b.ariaBusy === "true") return;
    if (!b.classList.contains("sure")) {
      asking = true;
      b.textContent = question;
      b.classList.add("sure");
      b.removeAttribute("aria-label");
      timer = setTimeout(calm, 5000);
      return;
    }
    calm();
    asking = true; // A refresh would draw the row again, without the spinner.
    try {
      await busy(b, working, action);
    } catch (e) {
      toast(e);
    }
    asking = false;
  });
  return b;
}

function render() {
  const { schedules: jobs, alerts, alertsFailing, keys, asked, name } = current;
  const focused = document.activeElement?.id;
  // The step of the guide that's open. 0 means it's all set up. A job that has started once shows that the workflow file is right.
  // If a try failed for some other reason than the file, the job's own row says what to do.
  const fileMayBeWrong = (r) => !r || (condition(r).is === "bad" && explain(r, jobs[0]).fix === "change");
  const step = !jobs.length ? 3 : !everStarted(() => true) && jobs.every((s) => fileMayBeWrong(lastRun(s.name))) ? 4 : 0;

  const rank = { bad: 0, late: 1, busy: 2 };
  const rows = jobs
    .map((s) => ({ s, r: lastRun(s.name), c: condition(lastRun(s.name)) }))
    .sort((a, b) => (rank[a.c.is] ?? 3) - (rank[b.c.is] ?? 3) || Date.parse(a.s.next) - Date.parse(b.s.next));
  $("jobs").replaceChildren(...rows.map((row) => jobRow(row, step === 4)));
  headline(step, rows);

  $("add").hidden = step > 0 || jobs.length >= MAX_JOBS;
  show("full", jobs.length >= MAX_JOBS);
  show("alertsBroken", Boolean(alertsFailing));
  if (alertsFailing) $("brokenText").textContent = `${alerts} has refused our messages since ${when(alertsFailing)}.`;
  show("setup", step > 0);
  if (step) renderGuide(step);
  show("noAlerts", jobs.length > 0 && !alerts);
  show("alertsSet", Boolean(alerts));
  $("alertsNow").textContent = `Problems in this repository go to ${alerts}. If a job works, you hear nothing.`;
  $("keys").replaceChildren(...keys.map(keyRow));
  show("agents", keys.length > 0);
  // Only once a job is ready, so that it never comes between someone and that.
  if (step) show("heard", false);
  else if ($("heardThanks").hidden) askHeard(name, asked);
  if (focused && document.activeElement?.id !== focused) $(focused)?.focus();
}

/** One sentence that answers "is everything all right?". */
function headline(step, rows) {
  const count = (is) => rows.filter((row) => row.c.is === is).length;
  const jobs = (n) => (n === 1 ? "1 job" : `${n} jobs`);
  const soonest = rows.map(({ s }) => s).sort((a, b) => Date.parse(a.next) - Date.parse(b.next))[0];
  const next = soonest ? `Next start: ${soonest.name}, ${when(soonest.next)}.` : "";
  const [title, sub] =
    step === 4 ? ["One thing left to do", "Your job is saved. Its workflow file needs a small change before we can start it."]
    : step ? ["Set up your first job", "It takes a few minutes."]
    : count("bad") ? [count("bad") === rows.length && rows.length > 1 ? "All your jobs have a problem" : `${jobs(count("bad"))} ${count("bad") === 1 ? "has" : "have"} a problem`, next]
    : count("late") ? [`${jobs(count("late"))} ${count("late") === 1 ? "is" : "are"} late`, "GitHub isn’t starting it yet. We’re still trying."]
    : count("busy") ? [`${jobs(count("busy"))} ${count("busy") === 1 ? "has" : "have"} started`, "The result usually shows here within seconds of the job ending, but can take 10 minutes."]
    : count("good") ? ["All good", next]
    : ["Ready to go", next];
  $("headline").textContent = title;
  $("sub").textContent = sub;
}

function renderGuide(step) {
  [...$("guide").children].forEach((li, i) => {
    li.className = i + 1 < step ? "past" : i + 1 === step ? "now" : "later";
    if (i + 1 === step) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
  $("done1").textContent = `As ${$("login").textContent}`;
  $("done2").textContent = current ? `Using ${current.name}` : "";
  const first = current?.schedules[0];
  $("done3").textContent = first ? `${first.name}: ${scheduleWords(first)}` : "";
  if ($("dialog").open) return; // The dialog is using the form.
  if (step === 3 && !$("step3").contains($("schedule"))) {
    fill();
    $("step3").append($("schedule"));
  }
  if (step === 4) {
    fillChange(first);
    $("step4").append($("change"));
  }
}

/** Moves the keyboard and screen readers on to the step that has just opened. */
function focusStep() {
  const heading = document.querySelector("#guide .now h2");
  if (heading && !$("setup").hidden) Object.assign(heading, { tabIndex: -1 }).focus();
  else $("headline").focus();
}

function jobRow({ s, r, c }, setting) {
  const trouble = c.is === "bad" || c.is === "late" ? explain(r, s) : null;
  const runs = openHistory.get(s.name) ?? current.runs.filter((run) => run.schedule === s.name);
  const fixes = trouble && [
    trouble.fix === "change" && button(`fix-${s.name}`, "Show me how", `Show me how to fix ${s.name}`, () => openChange(s)),
    trouble.fix === "edit" && button(`fix-${s.name}`, "Change the branch", `Change the branch for ${s.name}`, () => openJob(s, "ref")),
    trouble.link && el("a", { href: trouble.link[1], textContent: trouble.link[0], ...(trouble.link[1] !== "/install" && { target: "_blank", rel: "noopener" }) }),
  ].filter(Boolean);
  const past = el("div", { className: "runs" }, el("ul", { ariaLabel: `Earlier runs of ${s.name}` }, ...runs.map(pastRun)),
    ...(runs.length < current.counts[s.name] ? [button(`older-${s.name}`, "Show older runs", `Show older runs of ${s.name}`, () => showOlder(s, runs))] : []));
  const result = r?.url ? el("a", { href: r.url, target: "_blank", rel: "noopener", textContent: c.text }) : c.text;

  return el("li", { className: `job ${c.is}` },
    icon(c.is),
    el("div", { className: "what" }, el("h2", { textContent: s.name }), el("span", { textContent: `${s.workflow} on ${s.ref}` })),
    el("div", { className: "last" }, el("small", { textContent: "Last run" }), el("b", {}, result),
      r?.state === "running" ? el("span", { textContent: `${capital(when(r.dispatched))}. Waiting for the result` })
        : r ? el("span", { textContent: r.manual ? `Run by hand ${when(r.due)}` : `${capital(when(r.due))}${minutesLate(r) ? `, ${minutesLate(r)} min late` : ""}` })
        : setting ? "" : button(`check-${s.name}`, "Is its file ready?", `Is the workflow file for ${s.name} ready?`, () => openChange(s))),
    el("div", { className: "next" }, el("small", { textContent: "Next start" }), el("b", { textContent: capital(when(s.next)) + yours(s.timezone) }), el("span", { textContent: scheduleWords(s) })),
    el("div", { className: "do" },
      twoStep(`run-${s.name}`, "Run now", `Run ${s.name} now`, "Start it now?", "Starting…", () => runNow(s)),
      button(`edit-${s.name}`, "Edit", `Edit ${s.name}`, () => openJob(s)),
      ...(runs.length > 1 ? [historyButton(s, runs, past)] : [])),
    ...(trouble ? [el("div", { className: "why" }, el("p", { textContent: trouble.why }), ...fixes)] : []),
    ...(runs.length > 1 ? [past] : []),
  );
}

/** Shows or hides a job's earlier runs. With only one run, the row already says it all. */
function historyButton(s, runs, past) {
  const open = openHistory.has(s.name);
  const b = button(`past-${s.name}`, "History", `Earlier runs of ${s.name}`, () => {
    past.hidden = !past.hidden;
    b.setAttribute("aria-expanded", String(!past.hidden));
    past.hidden ? openHistory.delete(s.name) : openHistory.set(s.name, runs);
  });
  past.hidden = !open;
  b.setAttribute("aria-expanded", String(open));
  return b;
}

async function showOlder(s, runs) {
  asking = true; // A refresh would draw the row again, without the spinner.
  try {
    const { runs: older } = await busy($(`older-${s.name}`), "Loading…", () => call("GET", `/${current.name}/schedules/${s.name}/runs?before=${runs.at(-1).due}`));
    openHistory.set(s.name, [...runs, ...older]);
    if (!older.length) current.counts[s.name] = runs.length;
    render();
    // On to the first of the new ones, for keyboards and screen readers.
    const first = $(`past-${s.name}`).closest(".job").querySelectorAll(".runs li")[runs.length];
    if (first) Object.assign(first, { tabIndex: -1 }).focus({ preventScroll: true });
  } catch (e) {
    toast(e);
  }
  asking = false;
}

/** Adds what's new to the histories that are open, so a refresh doesn't fold them back to the first page. */
function updateHistory() {
  for (const [name, runs] of openHistory) {
    const latest = current.runs.filter((r) => r.schedule === name);
    const known = new Set(latest.map((r) => r.due));
    openHistory.set(name, [...latest, ...runs.filter((r) => !known.has(r.due))]);
  }
}

function pastRun(r) {
  const c = condition(r);
  const extra = [r.manual && "Run by hand.", minutesLate(r) && `Started ${minutesLate(r)} min late.`, r.error && `${r.error}.`].filter(Boolean).join(" ");
  return el("li", {}, icon(c.is), el("span", { textContent: capital(when(r.due)) }),
    el("span", {}, r.url ? el("a", { href: r.url, target: "_blank", rel: "noopener", textContent: c.text }) : c.text), el("span", { className: "help", textContent: extra }));
}

function keyRow(k) {
  const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  return el("li", {},
    el("div", {}, el("b", { textContent: k.client }), el("span", { textContent: `Approved by ${k.by} on ${day(k.created)}. ${k.used ? `Last used on ${day(k.used)}.` : k.collected ? "Not used yet." : "The agent hasn’t collected it yet."}` })),
    twoStep(`key-${k.id}`, "Revoke", `Revoke the key for ${k.client}`, "Revoke for good?", "Revoking…", async () => {
      await call("DELETE", `/${current.name}/keys/${k.id}`);
      await load(current.name);
      toast(`${k.client} can’t change this repository’s jobs any more.`);
    }),
  );
}

let toastTimer;
/** A message at the bottom of the screen. Errors stay until the next message. */
function toast(message) {
  clearTimeout(toastTimer);
  if (message instanceof Error) return sayError("toast", message);
  say("toast", message);
  toastTimer = setTimeout(() => ($("toast").textContent = ""), 10_000);
}

// ── The dialog ──

/** Puts the parts back, so the guide can have them. */
const emptyDialog = () => $("parts").append(...$("dialogBody").children);

function openDialog(title, part) {
  $("dialogTitle").textContent = title;
  emptyDialog();
  $("dialogBody").append($(part));
  if (!$("dialog").open) $("dialog").showModal();
}
$("close").onclick = () => $("dialog").close();
$("dialog").addEventListener("close", () => {
  if ($("dialog").open) return; // It has opened again with something else.
  emptyDialog();
  asking = false;
  if (current) render();
  // The button that opened it may have gone, now that its work is done.
  if (document.activeElement === document.body) $("headline").focus();
});

function openJob(s, field = "often") {
  // A half-filled new job is still there if the dialog was closed by accident.
  if (s || editing || !$("parts").contains($("schedule")) || !$("schedule").dataset.draft) fill(s);
  openDialog(s ? `Edit ${s.name}` : "Add a job", "schedule");
  if (field === "ref") $("more").open = true;
  $(s ? field : $("chooseFile").hidden ? "workflow" : "file").focus();
}

function openChange(s) {
  fillChange(s);
  openDialog(`Change ${s.workflow}`, "change");
  $("dialogTitle").focus();
}

function openAlerts() {
  $("alerts").reset();
  $("alertsResult").textContent = "";
  openDialog(current.alerts ? "Change where alerts go" : "Add alerts", "alerts");
  $("url").focus();
}
$("add").onclick = () => openJob(null);
$("changeAlerts").onclick = $("fixAlerts").onclick = $("addAlerts").onclick = openAlerts;

// ── The workflow file ──

let changing = null;
function fillChange(s) {
  changing = s.name;
  const r = lastRun(s.name);
  document.querySelectorAll("#change .file").forEach((node) => (node.textContent = s.workflow));
  $("changeWhy").textContent = r && condition(r).is === "bad" ? `The last try didn’t work. ${explain(r, s).why}` : "";
  $("editFile").href = editLink(s);
  const where = s.ref === current.branch ? s.ref : `${s.ref}, and to ${current.branch} too`;
  $("branches").textContent = `Commit it to ${where}, before the first start ${when(s.next)}.`;
  $("changeResult").textContent = "";
}
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("yaml").textContent);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("yaml"));
    $("copy").textContent = "Selected. Now copy it";
  }
  setTimeout(() => ($("copy").textContent = "Copy"), 3000);
};
$("tryIt").onclick = async () => {
  if ($("tryIt").ariaBusy === "true") return;
  $("changeResult").textContent = "";
  try {
    const inDialog = $("dialog").open;
    await busy($("tryIt"), "Starting…", () => runNow(current.schedules.find((s) => s.name === changing)));
    if (inDialog) $("dialog").close();
    else focusStep();
  } catch (e) {
    sayError("changeResult", e);
  }
};

/** Starts a job and shows it running. Throws if it wasn't started. */
async function runNow(s) {
  try {
    await call("POST", `/${current.name}/schedules/${s.name}/run`);
  } catch (e) {
    if (e.signedOut) throw e;
    // If GitHub refused, the run is saved, and the reason is worded better than GitHub's.
    await load(current.name).catch(() => {});
    const r = lastRun(s.name);
    throw new Error(r?.manual && r.error === e.message ? `${s.name} didn’t start. ${explain(r, s).why}` : `${e.message}.`);
  }
  watching = s.name;
  polls = 0;
  await load(current.name);
  toast(`${s.name} has started. We’ll show the result here.`);
}

// ── The job form ──

/** Fills in the form for a new job, unless given one. */
function fill(s) {
  editing = s?.name ?? null;
  $("schedule").reset(); // Also clears the red borders that emptying a box would leave.
  delete $("schedule").dataset.draft;
  const { workflow = "", name = "", cron = "0 2 * * *", ref = current.branch, timezone = zoneHere } = s ?? {};
  const files = [...new Set([...current.workflows, ...(workflow ? [workflow] : [])])];
  $("file").replaceChildren(el("option", { value: "", textContent: "Choose a file" }), ...files.map((f) => el("option", { value: f, textContent: f })), el("option", { value: "?", textContent: "It isn’t in this list" }));
  $("file").value = workflow || (files.length === 1 ? files[0] : "");
  $("file").required = files.length > 0;
  show("chooseFile", files.length > 0);
  show("noFiles", !files.length);
  $("newFile").href = github("actions/new");
  $("workflow").value = workflow;
  const c = readCron(cron) ?? { often: "cron" };
  $("often").value = c.often;
  $("cron").value = cron;
  $("time").value = c.time ?? "02:00";
  $("past").value = c.past ?? "0";
  $("step").value = c.step ?? "15";
  $("date").value = c.date ?? "1";
  if (c.days) document.getElementsByName("days").forEach((box) => (box.checked = c.days.includes(Number(box.value))));
  if (![...$("timezone").options].some((o) => o.value === timezone)) $("timezone").append(el("option", { value: timezone, textContent: timezone }));
  $("timezone").value = timezone;
  Object.assign($("name"), { value: name });
  $("ref").value = ref;
  $("more").open = false;
  $("save").textContent = s ? "Save changes" : "Save job";
  $("remove").replaceChildren(...(s ? [twoStep("delete", "Delete this job", `Delete ${s.name}`, "Delete for good?", "Deleting…", () => remove(s))] : []));
  $("scheduleResult").textContent = "";
  lastName = "";
  sync();
}

async function remove(s) {
  await call("DELETE", `/${current.name}/schedules/${s.name}`);
  $("dialog").close();
  await load(current.name);
  toast(`${s.name} is deleted. Its workflow file is still on GitHub.`);
}

const chosenFile = () => ($("chooseFile").hidden || $("file").value === "?" ? $("workflow").value.trim() : $("file").value);

function chosenCron() {
  const [hour, minute] = $("time").value.split(":").map(Number);
  const at = $("time").value ? `${minute} ${hour}` : "";
  const days = [...document.getElementsByName("days")].filter((box) => box.checked).map((box) => box.value);
  return {
    day: () => at && `${at} * * *`,
    weekdays: () => at && `${at} * * 1-5`,
    days: () => at && days.length && `${at} * * ${days.length === 7 ? "*" : days.sort().join(",")}`,
    month: () => at && `${at} ${$("date").value} * *`,
    hour: () => $("past").value && `${Number($("past").value)} * * * *`,
    minutes: () => `*/${$("step").value} * * * *`,
    cron: () => $("cron").value.trim(),
  }[$("often").value]();
}

let lastName = "";
/** Shows the boxes that fit the choices so far, and when the job would start. */
function sync() {
  const often = $("often").value;
  document.querySelectorAll("#schedule [data-for]").forEach((node) => {
    node.hidden = !node.dataset.for.split(" ").includes(often);
    // A hidden box mustn't stop the form from saving.
    node.querySelectorAll("input,select").forEach((input) => (input.disabled = node.hidden));
  });
  const typed = $("chooseFile").hidden || $("file").value === "?";
  show("typeFile", typed);
  $("workflow").required = typed;
  $("workflow").disabled = !typed;

  // The name follows the file name until someone types their own.
  const suggested = chosenFile().replace(/\.ya?ml$/, "");
  if (!editing && ($("name").value === "" || $("name").value === lastName)) {
    const taken = (n) => current.schedules.some((s) => s.name === n);
    let name = suggested;
    for (let i = 2; name && taken(name); i++) name = `${suggested}-${i}`;
    $("name").value = lastName = name;
  }
  $("moreText").replaceChildren(...($("name").value ? ["Called ", el("b", { textContent: $("name").value }), ", on "] : ["On "]), el("b", { textContent: $("ref").value || "no branch" }), ".");
  preview();
}

let previewTimer;
let previewing = "";
function preview() {
  const cron = chosenCron();
  const timezone = $("timezone").value;
  const wanted = `cron=${encodeURIComponent(cron || "")}&timezone=${encodeURIComponent(timezone)}`;
  if (wanted === previewing) return;
  clearTimeout(previewTimer);
  previewing = wanted;
  $("preview").ariaBusy = String(Boolean(cron)); // Until the new times arrive, the old ones are dimmed.
  if (!cron) return say("preview", $("often").value === "days" ? "Pick at least one day." : "");
  previewTimer = setTimeout(async () => {
    try {
      const { next } = await send("GET", `/api/preview?${wanted}`, undefined, null);
      if (wanted !== previewing) return;
      $("preview").ariaBusy = "false";
      say("preview", `Starts ${when(next[0])}${next[1] ? `, then ${list(next.slice(1).map(when))}` : ""}${yours(timezone)}.`);
    } catch (e) {
      if (wanted !== previewing) return;
      $("preview").ariaBusy = "false";
      sayError("preview", e);
      previewing = ""; // Try again on the next change.
    }
  }, 200);
}
$("schedule").addEventListener("input", (event) => {
  $("schedule").dataset.draft = "1";
  // Moving to cron starts from the times already chosen.
  if (event.target === $("often") && $("often").value !== "cron") lastCron = "";
  sync();
});
let lastCron = "";
$("often").addEventListener("focus", () => (lastCron = chosenCron() || ""));
$("often").addEventListener("change", () => {
  if ($("often").value === "cron" && lastCron) $("cron").value = lastCron;
  sync();
});
// A box that needs fixing may be in the closed part.
$("more").addEventListener("invalid", () => ($("more").open = true), true);

/** Runs a form's save, with the button showing `words` and the outcome shown beside it. */
function onSubmit(form, result, words, save) {
  $(form).addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = $(form).querySelector(".btn");
    if (submit.ariaBusy === "true") return;
    $(result).textContent = "";
    try {
      await busy(submit, words, save);
    } catch (e) {
      sayError(result, e);
    }
  });
}

onSubmit("alerts", "alertsResult", "Sending a test…", async () => {
  const { alerts } = await call("PUT", `/${current.name}/alerts`, { url: $("url").value });
  $("alerts").reset();
  await load(current.name);
  $("dialog").close();
  toast(`Saved. There’s a test message in ${alerts}.`);
});

onSubmit("schedule", "scheduleResult", "Saving…", async () => {
  const [name, ref] = [$("name").value.trim(), $("ref").value.trim()];
  const [workflow, cron, timezone] = [chosenFile(), chosenCron(), $("timezone").value];
  if (!cron) throw new Error("Pick at least one day");
  const exists = (n) => current.schedules.some((s) => s.name === n);
  if (name !== editing && exists(name)) throw new Error(`There’s already a job called ${name}. Edit that one, or pick another name`);
  const saved = await call("PUT", `/${current.name}/schedules/${name}`, { workflow, ref, cron, timezone });
  // Jobs are stored by name, so a new name makes a new one. Without this, the job would run twice.
  if (editing && editing !== name && exists(editing)) await call("DELETE", `/${current.name}/schedules/${editing}`);
  editing = null;
  delete $("schedule").dataset.draft;
  await load(current.name);
  toast(`Saved. ${name} starts ${when(saved.next)}.`);
  if (!$("dialog").open) return focusStep();
  // Every workflow file needs the same change once, and a run that started shows that it's been made.
  const ready = everStarted((s) => s.workflow === workflow && s.ref === ref);
  $("dialog").close();
  if (!ready && current.schedules.length > 1) openChange(current.schedules.find((s) => s.name === name));
});

// ── Loading, and keeping up to date ──

const LOADING_SLOW = 5000;
let refreshTimer;
/** Refreshes since someone last did something. It stops at a limit, so an open page doesn't ask all day. */
let polls = 0;
const MAX_POLLS = 40;

async function load(name) {
  const repo = await call("GET", `/${name}`);
  if ($("repo").value !== name) return; // Another repository was picked meanwhile.
  const same = JSON.stringify(repo) === JSON.stringify(current);
  current = repo;
  updateHistory();
  loaded = true;
  if (!same) render();
  loading(false);
  show("status", false);
  show("retry", false);
  show("detail");
  const run = watching && lastRun(watching);
  if (run?.state === "done") {
    toast(`${watching}: ${condition(run).text.toLowerCase()}.`);
    watching = null;
  }
  plan();
}

/** Looks again while a job is running, and just after the next one is due. Never when the page is hidden. */
function plan() {
  clearTimeout(refreshTimer);
  if (document.hidden || !current?.schedules.length || polls >= MAX_POLLS) return;
  const busy = current.schedules.some((s) => lastRun(s.name)?.state === "running" || lastRun(s.name)?.state === "pending");
  const due = Math.min(...current.schedules.map((s) => Date.parse(s.next))) - Date.now() + 15_000;
  const wait = Math.max(5000, Math.min(due, busy ? (polls < 12 ? 5000 : 30_000) : Infinity));
  if (wait < 6 * 3_600_000) refreshTimer = setTimeout(refresh, wait);
}

async function refresh() {
  polls++;
  if (asking || $("dialog").open || !$("choose").hidden) return plan();
  try {
    await load(current.name);
  } catch {
    plan(); // The page is still useful as it is.
  }
}
document.addEventListener("visibilitychange", () => {
  clearTimeout(refreshTimer);
  if (document.hidden || !current) return;
  polls = 0;
  refresh();
});

async function open(name) {
  current = null;
  watching = null;
  polls = 0;
  clearTimeout(refreshTimer);
  openHistory.clear();
  show("detail", false);
  show("heardThanks", false);
  show("heardForm");
  remember(name);
  await attempt(`Loading ${name}…`, () => load(name), () => open(name), () => $("repo").value === name);
}
/** Remembers the repository in the address, and in the browser for next time. */
function remember(name) {
  history.replaceState(null, "", `/app#${name}`);
  localStorage.setItem("repo", name);
}

/** Loads something, saying so if it's slow, and offering to try again if it fails. */
async function attempt(message, work, again, wanted = () => true) {
  show("retry", false);
  loading(true, message);
  const slow = setTimeout(() => {
    if (!wanted()) return;
    say("status", "Still loading. GitHub is slow to answer.");
    $("status").classList.remove("sr");
  }, LOADING_SLOW);
  try {
    await work();
  } catch (e) {
    if (!wanted()) return;
    loading(false);
    sayError("status", e);
    $("retry").onclick = again;
    show("retry");
  } finally {
    clearTimeout(slow);
  }
}

/** Opens one of the screens that stand in for the jobs, and moves the keyboard and screen readers to it. */
function showOnly(id, title) {
  ["status", "loading", "retry", "pick", "detail"].forEach((other) => show(other, false));
  show(id);
  $(title).focus();
}

/** Says why someone is back from GitHub without being signed in. It doesn't send them straight there again. */
function signedOut(why) {
  $("signedOutTitle").textContent = why === "cancelled" ? "You’re not signed in" : "Sign-in didn’t work";
  $("signedOutText").textContent = why === "cancelled" ? "You cancelled on GitHub, so nothing has been set up." : "That can happen if GitHub’s page was open for more than 10 minutes. Please try again.";
  const next = query.get("next") ?? "";
  if (/^\/setup\/[0-9a-f]{64}$/.test(next)) $("signIn").href = `/login?next=${next}`;
  show("headerStart");
  showOnly("signedOut", "signedOutTitle");
}

async function start() {
  if (query.has("signin")) return signedOut(query.get("signin"));
  let repos, installed, more;
  await attempt("Loading your repositories…", async () => {
    const answer = await call("GET", "");
    $("login").textContent = answer.login;
    show("who");
    ({ repos, installed, more } = answer);
  }, start);
  if (!repos) return;
  if (!repos.length && requested) return showOnly("waiting", "waitingTitle");
  if (requested) toast("If an owner has to approve Tockodile, those repositories show here once they have.");
  const many = repos.length > 1;
  show("pick", repos.length > 0);
  show("repo", many);
  show("repoLabel", many);
  show("onlyRepo", !many);
  if (!repos.length) {
    loading(false);
    show("status", false);
    $("headline").textContent = "Set up your first job";
    $("sub").textContent = "It takes a few minutes.";
    if (installed) $("installText").textContent = "Tockodile is installed, but not on a repository that you can change. Choose one on GitHub, or ask for write access to it. Archived repositories don’t count.";
    ["add", "settings"].forEach((id) => show(id, false));
    show("setup");
    show("detail");
    return renderGuide(2);
  }
  $("onlyRepo").textContent = repos[0];
  $("repo").replaceChildren(...repos.map((name) => el("option", { value: name, textContent: name })));
  const wanted = [decodeURIComponent(location.hash.slice(1)), localStorage.getItem("repo")].find((name) => repos.includes(name));
  show("search", repos.length > MANY_REPOS);
  show("findRepo", repos.length > MANY_REPOS);
  show("tooMany", more);
  const choose = () => {
    $("find").value = "";
    listChoices(repos);
    clearTimeout(refreshTimer);
    showOnly("choose", "chooseTitle");
  };
  $("find").oninput = () => listChoices(repos);
  $("search").onclick = choose;
  if (!wanted && many) return choose();
  if (wanted) $("repo").value = wanted;
  await open($("repo").value);
}
/** Fills in the list of repositories, with only those that match the search. If that's just one, it's picked. */
function listChoices(repos) {
  const words = $("find").value.trim().toLowerCase();
  const found = repos.filter((name) => name.toLowerCase().includes(words));
  $("chosen").replaceChildren(el("option", { value: "", textContent: found.length ? "Choose a repository" : "Nothing matches" }), ...found.map((name) => el("option", { value: name, textContent: name })));
  if (words && found.length === 1) $("chosen").value = found[0];
}
$("repo").addEventListener("change", () => open($("repo").value));
$("choose").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("repo").value = $("chosen").value;
  show("choose", false);
  show("pick");
  await open($("repo").value);
  if (current) focusStep();
});

// The drawing is decoration, so if it's missing, leave no gap.
document.querySelectorAll(".tock").forEach((img) => img.addEventListener("error", () => (img.hidden = true)));
$("date").replaceChildren(...Array.from({ length: 28 }, (_, i) => el("option", { value: i + 1, textContent: i + 1 })));
$("timezone").replaceChildren(
  el("optgroup", { label: "Most used" }, ...[...new Set([zoneHere, "UTC"])].map((value) => el("option", { value, textContent: value === zoneHere ? `${value} (yours)` : value }))),
  el("optgroup", { label: "All" }, ...Intl.supportedValuesOf("timeZone").filter((z) => z !== zoneHere && z !== "UTC").map((value) => el("option", { value, textContent: value }))),
);
start();
