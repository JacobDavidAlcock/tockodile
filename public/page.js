// Shared by app.js and setup.js.
const $ = (id) => document.getElementById(id);
const show = (id, on = true) => ($(id).hidden = !on);
const zoneHere = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Builds an element. Text is always set as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * Calls the API. If the session has ended, goes to `signIn` instead of returning. Without `signIn` it
 * throws an error marked `signedOut`, so that nobody loses what they've typed.
 */
async function send(method, path, body, signIn = "/login") {
  let res;
  try {
    res = await fetch(path, { method, body: body && JSON.stringify(body) });
  } catch {
    throw new Error("Can’t reach Tockodile. Check your connection and try again");
  }
  if (res.status === 401) {
    if (!signIn) throw Object.assign(new Error("You’ve been signed out."), { signedOut: true });
    location.href = signIn;
    return new Promise(() => {}); // The page is leaving.
  }
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error ?? "Something went wrong. Try again");
  return data;
}

function say(id, message, bad = false) {
  $(id).textContent = message;
  $(id).classList.toggle("bad", bad);
  show(id);
}

/**
 * Shows that a button is working until `work` ends, and ignores more presses. It isn't disabled, because
 * that would lose the keyboard's place.
 */
async function busy(button, words, work) {
  if (button.ariaBusy === "true") return;
  const { textContent: text, ariaLabel: label } = button;
  button.style.minWidth = `${button.offsetWidth}px`; // So that it never shrinks.
  button.ariaBusy = "true";
  button.ariaLabel = null;
  button.textContent = words;
  try {
    return await work();
  } finally {
    button.style.minWidth = "";
    button.ariaBusy = null;
    button.ariaLabel = label;
    button.textContent = text;
  }
}

/** Shows or hides the grey shapes that stand in for a page. While they show, only screen readers get the words. */
function loading(on, message) {
  show("loading", on);
  $("status").classList.toggle("sr", on);
  if (message) say("status", message);
}

/** Shows what went wrong. Signing in opens a new tab, so that a half-filled form stays as it is. */
function sayError(id, e) {
  say(id, e.message, true);
  if (e.signedOut) $(id).append(" ", el("a", { href: "/login", target: "_blank", textContent: "Sign in again" }), ", then come back here and retry.");
}

// ── Times, always in the reader's own timezone ──

/** Such as "today at 02:00" or "Mon 4 Jan at 02:00". */
function when(iso) {
  const date = new Date(iso);
  const now = new Date();
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((midnight(date) - midnight(now)) / 86_400_000);
  const year = date.getFullYear() === now.getFullYear() || Math.abs(days) < 300 ? undefined : "numeric";
  const day = { "-1": "yesterday", 0: "today", 1: "tomorrow" }[days] ?? date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year }).replace(",", "");
  return `${day} at\u00a0${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const list = (items) => new Intl.ListFormat("en-GB").format(items);

// ── Cron, in words ──

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const STEPS = ["5", "10", "15", "20", "30"];

/** Turns a common cron expression into the choices on the form, or returns null if it isn't one of those. */
function readCron(cron) {
  const [minute, hour, date, month, day, ...rest] = cron.trim().split(/\s+/);
  if (day === undefined || rest.length || month !== "*") return null;
  const step = minute.match(/^\*\/(\d+)$/)?.[1];
  const daily = date === "*" && day === "*";
  if (STEPS.includes(step) && hour === "*" && daily) return { often: "minutes", step };
  if (!/^\d+$/.test(minute)) return null;
  if (hour === "*" && daily) return { often: "hour", past: String(Number(minute)) };
  if (!/^\d+$/.test(hour)) return null;
  const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (daily) return { often: "day", time };
  if (date === "*" && day === "1-5") return { often: "weekdays", time };
  if (date === "*" && /^[0-7](,[0-7])*$/.test(day)) return { often: "days", time, days: [...new Set(day.split(",").map((d) => Number(d) % 7))] };
  if (day === "*" && /^\d+$/.test(date) && Number(date) <= 28) return { often: "month", time, date: String(Number(date)) };
  return null;
}

/** Such as "Every day at 02:00". Other expressions stay as they are. */
function cronWords(cron) {
  const c = readCron(cron);
  if (!c) return `Cron: ${cron}`;
  const mondayFirst = (days) => [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return {
    minutes: () => `Every ${c.step} minutes`,
    hour: () => (c.past === "0" ? "Every hour, on the hour" : `Every hour, at ${c.past} past`),
    day: () => `Every day at ${c.time}`,
    weekdays: () => `Monday to Friday at ${c.time}`,
    days: () => `Every ${list(mondayFirst(c.days).map((d) => DAYS[d]))} at ${c.time}`,
    month: () => `Day ${c.date} of every month at ${c.time}`,
  }[c.often]();
}
/** The timezone only matters to the reader if it isn't theirs. */
const scheduleWords = (s) => cronWords(s.cron) + (s.timezone === zoneHere ? "" : `, ${s.timezone === "UTC" ? "UTC" : `${s.timezone.split("/").pop().replaceAll("_", " ")} time`}`);
const yours = (timezone) => (timezone === zoneHere ? "" : ", your time");

// ── "Where did you hear about us?", on both pages ──

/** Asks once per repository, and once per browser. */
function askHeard(repo, asked) {
  const on = !asked && !localStorage.getItem("asked");
  show("heard", on);
  if (!on) return;
  const answer = async (body) => {
    localStorage.setItem("asked", "1");
    // It's optional, so a failure isn't worth anyone's time.
    send("POST", `/api/repos/${repo}/heard`, body, null).catch(() => {});
    show("heardForm", false);
    say("heardThanks", body.from === "skipped" ? "No problem." : "Thank you. That helps us.");
    $("heardThanks").focus();
  };
  $("heardForm").onclick = ({ target }) => {
    const from = target.dataset?.from;
    if (from === "other") {
      show("heardOther");
      $("heardWords").focus();
    } else if (from) answer({ from });
  };
  $("heardForm").onsubmit = (event) => {
    event.preventDefault();
    answer({ from: "other", words: $("heardWords").value });
  };
}
