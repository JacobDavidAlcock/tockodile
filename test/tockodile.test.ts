import { createHmac } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import { nextSlot } from "../src/cron";
import { describeCron, format, opsStub, scrub } from "../src/ops";
import type { Repo } from "../src/repo";

const ALERTS = "https://hooks.slack.com/services/test";
type Reply = () => Response;
type SlackBody = { text: string; blocks?: { type: string; text?: { text: string }; fields?: { type: string; text: string }[] }[] };

let repo: string;
let repoId: number;
let push: boolean;
let installation: Reply;
let cancelled: { authorization: string | null; token: string }[];
let cookie: string;
let count = 0;
let alerts: string[];
/** Makes Discord refuse the next monitor message once, as it does when several arrive together. */
let opsBusy = false;
let ops: { title: string; fields: { name: string; value: string }[] }[];
let calls: string[];
let dispatch: Reply;
let existingRuns: object[];
let run: { status: string; conclusion: string | null };
let alertStatus: number;

const started = () => Response.json({ workflow_run_id: 77, run_url: "", html_url: "https://github.com/run/77" });
/** A Slack alert in one line, as a person would read it. */
const shown = (body: SlackBody) =>
  body.blocks
    ? body.blocks.flatMap((b) => (b.type === "context" ? [] : [b.text, ...(b.fields ?? [])])).flatMap((t) => (t ? [t.text] : [])).join(" | ")
    : body.text;
const due = "5 Jan, 02:00 (UTC)";
const down = () => new Response("<html>", { status: 502 });

beforeEach(async () => {
  repo = `octo/repo-${++count}`;
  repoId = 1000 + count;
  push = true;
  installation = () => Response.json({ id: 5 });
  cancelled = [];
  [alerts, calls, existingRuns, ops] = [[], [], [], []];
  await runInDurableObject(opsStub(env), (_, state) => {
    state.storage.sql.exec("DELETE FROM sent");
    state.storage.sql.exec("DELETE FROM usage");
  });
  dispatch = started;
  run = { status: "in_progress", conclusion: null };
  alertStatus = 200;
  // Restored here, not after each test, so that messages sent late never reach the real network.
  vi.restoreAllMocks();
  // These tests make more requests a minute, as one person, than the limit allows. security.test.ts tests the limit.
  vi.spyOn(env.USER_LIMIT, "limit").mockResolvedValue({ success: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === "https://discord.com/api/webhooks/ops") {
      if (opsBusy) {
        opsBusy = false;
        return new Response(null, { status: 429, headers: { "retry-after": "0.01" } });
      }
      ops.push(...JSON.parse(String(init!.body)).embeds);
      return new Response(null, { status: 204 });
    }
    if (url === ALERTS) {
      if (alertStatus === 200) alerts.push(shown(JSON.parse(String(init!.body))));
      return new Response("ok", { status: alertStatus });
    }
    if (url === `https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token` && init?.method === "DELETE") {
      cancelled.push({ authorization: new Headers(init.headers).get("authorization"), token: JSON.parse(String(init.body)).access_token });
      return new Response(null, { status: 204 });
    }
    calls.push(`${init?.method} ${url}`);
    if (url.endsWith("/login/oauth/access_token")) {
      const { code, code_verifier } = JSON.parse(String(init!.body));
      return Response.json(code === "good" && code_verifier ? { access_token: "user-token" } : { error: "bad_verification_code" });
    }
    if (url.endsWith("/user")) return Response.json({ login: "jo" });
    const details = { id: repoId, full_name: repo, default_branch: "main", archived: false, permissions: { push } };
    if (url.endsWith(`/repos/${repo}`)) return Response.json(details);
    if (url.includes("/user/installations?")) return Response.json({ installations: [{ id: 5 }] });
    if (url.includes("/user/installations/5/repositories?")) return Response.json({ repositories: [details] });
    if (url.includes("/actions/workflows?")) return Response.json({ workflows: [{ path: ".github/workflows/nightly.yml" }] });
    if (url.endsWith("/installation")) return installation();
    if (url.endsWith("/access_tokens")) return Response.json({ token: "t" }, { status: 201 });
    if (url.endsWith("/dispatches")) return dispatch();
    if (url.includes("/runs?")) return Response.json({ workflow_runs: existingRuns });
    if (url.includes("/actions/runs/")) return Response.json({ id: 77, html_url: "https://github.com/run/77", ...run });
    if (url.endsWith("/workflows/nightly.yml")) return Response.json({ id: 1 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  cookie = await signIn();
  await setAlerts();
  alerts.length = 0;
  calls.length = 0;
});

const stub = () => env.REPO.get(env.REPO.idFromName(String(repoId)));
const visit = (path: string, headers: Record<string, string> = {}) =>
  exports.default.fetch(`https://x${path}`, { headers, redirect: "manual" });
const cookiePair = (res: Response, name: string) =>
  res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
async function signIn() {
  const start = await visit("/login");
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const end = await visit(`/auth/callback?code=good&state=${state}`, { cookie: cookiePair(start, "__Host-signin") });
  expect(end.headers.get("location")).toBe("/app");
  return cookiePair(end, "__Host-session");
}
const api = (method: string, path = "", body?: object, headers: Record<string, string> = {}) =>
  exports.default.fetch(`https://x/api/repos/${repo}${path}`, {
    method,
    headers: { cookie, origin: "https://x", ...headers },
    body: body && JSON.stringify(body),
  });
const setAlerts = (url = ALERTS) => api("PUT", "/alerts", { url });
const create = (extra = {}) =>
  api("PUT", "/schedules/nightly", { workflow: "nightly.yml", ref: "main", cron: "0 2 * * *", ...extra });
const dispatches = () => calls.filter((c) => c.endsWith("/dispatches")).length;
const list = async () => (await (await api("GET")).json()) as ReturnType<Repo["list"]>;

/** Pulls every timer into the past, then fires the alarm. */
async function tick() {
  await runInDurableObject(stub(), (_, state) => {
    const past = Date.now() - 1000;
    state.storage.sql.exec("UPDATE runs SET next_check = ?", past);
    state.storage.sql.exec("UPDATE alerts SET next_try = ?", past);
  });
  await runDurableObjectAlarm(stub());
}
async function makeDue() {
  await runInDurableObject(stub(), (_, state) => {
    state.storage.sql.exec("UPDATE schedules SET next_slot = ?", Date.UTC(2026, 0, 5, 2, 0));
  });
  await tick();
}
function send(event: string, payload: object, secret = "webhook-secret", path = "/github/webhook") {
  const body = JSON.stringify(payload);
  return exports.default.fetch(`https://x${path}`, {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });
}
const webhook = (id: number, conclusion: string, actor = "tockodile[bot]", secret?: string) =>
  send("workflow_run", { action: "completed", workflow_run: { id, conclusion, actor: { login: actor } }, repository: { id: repoId, full_name: repo } }, secret);

test("needs a session, and rejects tampered or borrowed cookies", async () => {
  expect((await api("GET", "", undefined, { cookie: "" })).status).toBe(401);
  const flipped = cookie.slice(0, -2) + (cookie.endsWith("AA") ? "BB" : "AA");
  expect((await api("GET", "", undefined, { cookie: flipped })).status).toBe(401);
  const pending = cookiePair(await visit("/login"), "__Host-signin").replace("__Host-signin", "__Host-session");
  expect((await api("GET", "", undefined, { cookie: pending })).status).toBe(401);
});

test("sign-in fails without the matching state or a good code", async () => {
  const start = await visit("/login");
  const url = new URL(start.headers.get("location")!);
  expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
  const pending = { cookie: cookiePair(start, "__Host-signin") };
  const state = url.searchParams.get("state");
  for (const [query, headers] of [["code=good&state=wrong", pending], [`code=good&state=${state}`, {}], [`code=bad&state=${state}`, pending], [`state=${state}`, pending]] as const) {
    const res = await visit(`/auth/callback?${query}`, headers);
    expect(res.headers.get("location")).toBe("/app?signin=failed");
    expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-signin=; .*Max-Age=0/)]);
  }
});

test("cancelling on GitHub leads to a page that says so, and keeps an agent's setup", async () => {
  const cancel = async (next = "") => {
    const start = await visit(`/login${next}`);
    const res = await visit("/auth/callback?error=access_denied", { cookie: cookiePair(start, "__Host-signin") });
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-session"))).toBe(false);
    return res.headers.get("location");
  };
  expect(await cancel()).toBe("/app?signin=cancelled");
  expect(await cancel("?next=https://evil.example")).toBe("/app?signin=cancelled");
  const setup = `/setup/${"a".repeat(64)}`;
  expect(await cancel(`?next=${setup}`)).toBe(`/app?signin=cancelled&next=${setup}`);
});

test("the main button signs people in, unless they already are", async () => {
  const out = await visit("/start");
  expect(out.headers.get("location")).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  const back = await visit("/start", { cookie });
  expect([back.headers.get("location"), back.headers.get("cache-control")]).toEqual(["/app", "no-store"]);
});

test("choosing repositories comes after signing in", async () => {
  const github = "https://github.com/apps/tockodile/installations/new";
  expect((await visit("/install", { cookie })).headers.get("location")).toBe(github);
  const start = await visit("/install");
  const url = new URL(start.headers.get("location")!);
  expect(url.pathname).toBe("/login/oauth/authorize");
  const end = await visit(`/auth/callback?code=good&state=${url.searchParams.get("state")}`, { cookie: cookiePair(start, "__Host-signin") });
  expect(end.headers.get("location")).toBe("/install");
});

test("sessions end after eight hours", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 3600_000 + 1000);
  expect((await api("GET")).status).toBe(401);
});

test("only people who can write to the repository get in", async () => {
  await create();
  push = false;
  expect((await api("GET")).status).toBe(404);
  expect((await create()).status).toBe(404);
  expect((await setAlerts()).status).toBe(404);
  expect((await api("DELETE", "/schedules/nightly")).status).toBe(404);
});

test("changes must come from our own page", async () => {
  expect((await api("DELETE", "/schedules/nightly", undefined, { origin: "https://evil.example" })).status).toBe(403);
});

test("lists repositories and never returns the webhook URL", async () => {
  const res = await exports.default.fetch("https://x/api/repos", { headers: { cookie } });
  expect(await res.json()).toEqual({ login: "jo", installed: true, more: false, repos: [repo] });
  push = false;
  const readOnly = await exports.default.fetch("https://x/api/repos", { headers: { cookie } });
  expect(await readOnly.json()).toEqual({ login: "jo", installed: true, more: false, repos: [] });
  push = true;
  const text = await (await api("GET")).text();
  expect(JSON.parse(text)).toMatchObject({ name: repo, branch: "main", workflows: ["nightly.yml"], alerts: "Slack" });
  expect(text).not.toContain("hooks.slack.com");
});

test("alerts only go to Slack or Discord, and only if a test message works", async () => {
  for (const url of [
    "http://hooks.slack.com/services/a", "https://evil.example/services/a", "https://hooks.slack.com.evil.example/services/a",
    "https://hooks.slack.com@evil.example/services/a", "https://169.254.169.254/", "nope",
  ]) expect((await setAlerts(url)).status).toBe(422);
  alertStatus = 404;
  expect((await setAlerts()).status).toBe(422);
  alertStatus = 200;
  expect((await setAlerts()).status).toBe(200);
  expect(alerts).toEqual([`🐊 *Job alerts will arrive here* | *Repository* | ${repo}`]);
});

test("jobs run without a webhook, and old problems aren't sent when one is added", async () => {
  await runInDurableObject(stub(), (_, state) => state.storage.kv.delete("alerts"));
  expect((await create()).status).toBe(200);
  await makeDue();
  expect(dispatches()).toBe(1);
  await webhook(77, "failure");
  expect((await list()).runs[0]).toMatchObject({ state: "done", conclusion: "failure" });
  expect((await setAlerts()).status).toBe(200);
  alerts.length = 0;
  await tick();
  expect(alerts).toEqual([]);
});

test("uninstalling the App forgets the repository", async () => {
  for (const [event, payload] of [
    ["installation", { action: "deleted", repositories: [{ id: repoId }] }],
    ["installation_repositories", { action: "removed", repositories_removed: [{ id: repoId }] }],
  ] as const) {
    await setAlerts();
    expect((await create()).status).toBe(200);
    await send(event, payload);
    expect(await list()).toMatchObject({ alerts: null, schedules: [] });
    expect(await runInDurableObject(stub(), (_, state) => state.storage.getAlarm())).toBeNull();
  }
});

test("a renamed repository keeps its schedules", async () => {
  await create();
  const old = repo;
  repo = `octo/renamed-${count}`;
  expect((await list()).schedules).toHaveLength(1);

  // GitHub doesn't find an installation by a repository's old name.
  calls.length = 0;
  await makeDue();
  expect(dispatches()).toBe(1);
  expect(calls.filter((c) => c.includes(old))).toEqual([]);

  // Links use the new name as soon as GitHub tells us about it.
  await webhook(77, "success");
  expect(await runInDurableObject(stub(), (_, state) => state.storage.kv.get("repo"))).toEqual({ id: repoId, name: repo });
});

test("rejects bad schedules and workflows GitHub doesn't have", async () => {
  expect((await create({ cron: "nope" })).status).toBe(400);
  expect((await create({ cron: "* * * * * *" })).status).toBe(400);
  expect((await create({ cron: "*/2 * * * *" })).status).toBe(400);
  expect((await create({ cron: "0,1 2 * * *" })).status).toBe(400);
  expect((await create({ timezone: "Mars/Base" })).status).toBe(400);
  expect((await create({ workflow: "missing.yml" })).status).toBe(422);
  expect((await list()).schedules).toEqual([]);
});

test("says what's wrong with a cron expression or timezone in plain words", async () => {
  const reason = async (input: object) => ((await (await create(input)).json()) as { error: string }).error;
  for (const cron of ["nope", "61 * * * *", "0 0 0 * * *"]) expect(await reason({ cron })).toMatch(/isn't valid. It needs five parts/);
  expect(await reason({ cron: "0 0 30 2 *" })).toBe("This cron expression never matches a date");
  expect(await reason({ timezone: "Mars/Base" })).toBe("timezone must be an IANA name, such as Europe/London or UTC");
});

test("slots follow the timezone through a clock change", () => {
  const at = (iso: string) => new Date(nextSlot("0 9 * * *", "Europe/London", Date.parse(iso))).toISOString();
  expect(at("2026-03-28T00:00:00Z")).toBe("2026-03-28T09:00:00.000Z");
  expect(at("2026-03-29T00:00:00Z")).toBe("2026-03-29T08:00:00.000Z");
});

test("sets the alarm for exactly the next slot", async () => {
  expect((await create()).status).toBe(200);
  const next = Date.parse((await list()).schedules[0]!.next!);
  expect(await runInDurableObject(stub(), (_, state) => state.storage.getAlarm())).toBe(next);
});

test("starts a due job once and stays quiet when it succeeds", async () => {
  await create();
  await makeDue();
  expect(dispatches()).toBe(1);
  await webhook(77, "success");
  await tick();
  expect(dispatches()).toBe(1);
  expect((await list()).runs[0]).toMatchObject({ state: "done", conclusion: "success", attempts: 1 });
  expect(alerts).toEqual([]);
});

test("sends one alert when a run fails, even if the webhook repeats", async () => {
  await create();
  await makeDue();
  await webhook(77, "failure");
  await webhook(77, "failure");
  expect(alerts).toEqual([`🔴 *<https://github.com/run/77|Job failed>* | *Job* | nightly | *Repository* | ${repo} | *Due* | ${due}`]);
});

test("ignores forged webhooks and runs started by other people", async () => {
  await create();
  await makeDue();
  expect((await webhook(77, "failure", undefined, "forged")).status).toBe(401);
  await webhook(77, "failure", "octocat");
  expect((await list()).runs[0]!.state).toBe("running");
});

test("finds out about a failure by polling if the webhook is lost", async () => {
  await create();
  await makeDue();
  run = { status: "completed", conclusion: "failure" };
  await tick();
  expect(alerts).toHaveLength(1);
});

test("sends one alert when a run is stuck in the queue", async () => {
  await create();
  await makeDue();
  run = { status: "queued", conclusion: null };
  await tick();
  await tick();
  expect(alerts).toEqual([`🚦 *<https://github.com/run/77|Job is stuck in GitHub's queue>* | *Job* | nightly | *Repository* | ${repo} | *Due* | ${due}`]);
});

test("doesn't start a job twice when GitHub's reply is lost", async () => {
  await create();
  dispatch = down;
  await makeDue();
  existingRuns = [{ id: 77, html_url: "https://github.com/run/77" }];
  dispatch = started;
  await tick();
  expect(dispatches()).toBe(1);
  expect((await list()).runs[0]).toMatchObject({ state: "running", url: "https://github.com/run/77" });
});

test("retries through an outage, says it's late, then says it started", async () => {
  await create();
  dispatch = down;
  await makeDue();
  for (let i = 0; i < 3; i++) await tick();
  expect(alerts).toEqual([
    `⏳ *<https://github.com/${repo}/actions/workflows/nightly.yml|Job hasn't started yet>* | *Job* | nightly | *Repository* | ${repo} | *Due* | ${due} | *Reason* | GitHub said 502 | *Tries so far* | 4 | *Still retrying* | Yes`,
  ]);
  dispatch = started;
  await tick();
  expect(alerts[1]).toMatch(/^🐢 \*<https:\/\/github\.com\/run\/77\|Job started late>\* .* \| \*Due\* \| 5 Jan, 02:00 \(UTC\) \| \*Started\* \| \d+ \w+, \d\d:\d\d \(UTC\)$/);
});

test("gives up at once when retrying can't help", async () => {
  await create();
  dispatch = () => Response.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, { status: 422 });
  await makeDue();
  await tick();
  expect(dispatches()).toBe(1);
  expect(alerts).toEqual([
    `❌ *<https://github.com/${repo}/actions/workflows/nightly.yml|Job didn't start>* | *Job* | nightly | *Repository* | ${repo} | *Due* | ${due} | *Reason* | GitHub said 422: Workflow does not have 'workflow_dispatch' trigger | *How to fix it* | Add workflow_dispatch under "on" in nightly.yml | *Tries* | 1 | *Still retrying* | No`,
  ]);
});

test("keeps an alert until it's delivered", async () => {
  await create();
  await makeDue();
  alertStatus = 500;
  await webhook(77, "failure");
  expect(alerts).toEqual([]);
  alertStatus = 200;
  await tick();
  expect(alerts).toHaveLength(1);
});

test("still sends alerts that were saved as plain sentences", async () => {
  await create();
  const old = "nightly, due at 02:00, failed. https://github.com/run/77";
  await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("INSERT INTO alerts (text, next_try) VALUES (?, 0)", old));
  alertStatus = 500;
  await tick();
  alertStatus = 200;
  await tick();
  await tick();
  expect(alerts).toEqual([old]);
});

test("tells the customer how every kind of run ended", async () => {
  const endings = { cancelled: "Job was cancelled or ran out of time", timed_out: "Job timed out", startup_failure: "Job didn't succeed" };
  await create();
  for (const [conclusion, title] of Object.entries(endings)) {
    await makeDue();
    await webhook(77, conclusion);
    expect(alerts.pop()).toContain(`<https://github.com/run/77|${title}>`);
    await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("DELETE FROM runs"));
  }
});

test("deleting a schedule leaves only the daily check", async () => {
  await create();
  expect((await api("DELETE", "/schedules/nightly")).status).toBe(204);
  expect((await api("DELETE", "/schedules/nightly")).status).toBe(404);
  const [alarm, check] = await runInDurableObject(stub(), async (_, state) => [await state.storage.getAlarm(), state.storage.kv.get<{ next: number }>("installed")!.next]);
  expect(alarm).toBe(check);
});

test("accepts the cron steps that GitHub accepts", async () => {
  expect((await create({ cron: "20/15 * * * *" })).status).toBe(200);
  const from = Date.parse("2026-01-01T00:00:00Z");
  expect(nextSlot("20/15 * * * *", "UTC", from)).toBe(nextSlot("20-59/15 * * * *", "UTC", from));
});

test("warns on the page when alerts stop getting through, until they work again", async () => {
  await create();
  await makeDue();
  alertStatus = 404;
  await webhook(77, "failure");
  expect((await list()).alertsFailing).not.toBeNull();
  alertStatus = 200;
  await tick();
  expect((await list()).alertsFailing).toBeNull();
});

test("tells the monitor channel about sign-ups and schedules, without repository names", async () => {
  await send("installation", { action: "created", installation: { account: { login: "octo", type: "User" } }, repositories: [{ id: repoId }] });
  await create();
  await create();
  await vi.waitFor(() => expect(ops.map((e) => e.title)).toEqual(["🎉 New sign-up", "⏰ New schedule"]));
  await send("installation", { action: "deleted", installation: { account: { login: "octo", type: "Organization" } }, repositories: [{ id: repoId }] });
  await vi.waitFor(() => expect(ops.at(-1)!.title).toBe("👋 Someone uninstalled Tockodile"));
  expect(JSON.stringify(ops)).toContain("octo");
  expect(JSON.stringify(ops)).not.toContain(repo);
});

test("tells the monitor channel about Marketplace plan changes, without email addresses", async () => {
  const plan = (action: string, secret = "marketplace-secret", event = "marketplace_purchase") => send(event, {
    action,
    sender: { login: "octo", email: "octo@example.com" },
    marketplace_purchase: { account: { login: "octo-org", type: "Organization", organization_billing_email: "bills@example.com" }, plan: { name: "Free" } },
  }, secret, "/github/marketplace");
  expect((await plan("purchased", "webhook-secret")).status).toBe(401);
  expect((await plan("purchased", "marketplace-secret", "ping")).status).toBe(204);
  expect((await plan("toString")).status).toBe(204);
  expect((await plan("purchased")).status).toBe(204);
  await vi.waitFor(() => expect(ops.map((e) => e.title)).toEqual(["🛒 New GitHub Marketplace order"]));
  expect((await plan("cancelled")).status).toBe(204);
  await vi.waitFor(() => expect(ops.at(-1)!.title).toBe("🛒 GitHub Marketplace plan cancelled"));
  expect(ops).toHaveLength(2);
  expect(JSON.stringify(ops)).toContain("octo-org");
  expect(JSON.stringify(ops)).not.toContain("example.com");
});

test("sends a monitor message again if Discord says to slow down", async () => {
  opsBusy = true;
  await create();
  await vi.waitFor(() => expect(ops).toHaveLength(1));
  expect(opsBusy).toBe(false);
});

test("tells the monitor channel about an outage once, not once per job", async () => {
  await create();
  await api("PUT", "/schedules/second", { workflow: "nightly.yml", ref: "main", cron: "0 2 * * *" });
  await vi.waitFor(() => expect(ops).toHaveLength(2)); // The two "New schedule" messages.
  ops.length = 0;
  dispatch = down;
  await makeDue();
  for (let i = 0; i < 4; i++) await tick();
  expect(ops.map((e) => e.title)).toEqual(["🚨 GitHub isn't starting jobs"]);
});

test("adds up a day's usage and posts it the next morning", async () => {
  await create();
  await makeDue();
  await webhook(77, "failure");
  await runInDurableObject(stub(), (_, state) => {
    const usage = state.storage.kv.get<{ days: Record<string, object> }>("usage")!;
    state.storage.kv.put("usage", { next: 0, days: { "2026-01-05": Object.values(usage.days)[0] } });
  });
  await tick();
  ops.length = 0;
  await runDurableObjectAlarm(opsStub(env));
  expect(ops).toHaveLength(1);
  expect(Object.fromEntries(ops[0]!.fields.map((f) => [f.name, f.value]))).toMatchObject({ "Repositories using it": "1", "Jobs started": "1", "Failed or cancelled": "1", "Never started": "0" });
});

test("puts common schedule times into words", () => {
  const words = {
    "0 2 * * *": "Every day at 02:00",
    "30 9 * * 1-5": "Monday to Friday at 09:30",
    "5 18 * * 7": "Every Sunday at 18:05",
    "*/15 * * * *": "Every 15 minutes",
    "0 * * * *": "Every hour, on the hour",
    "*/25 * * * *": "Cron: */25 * * * *",
    "0 2 1 * *": "Cron: 0 2 1 * *",
    "0 9-17 * * *": "Cron: 0 9-17 * * *",
  };
  for (const [cron, text] of Object.entries(words)) expect(describeCron(cron)).toBe(text);
});

test("other people's text can't add links, formatting or mentions to our messages", () => {
  const message = format({ kind: "proposed", title: "x", fields: { Agent: "- [hi](https://evil.example) **b** <@1>" } });
  expect(message.allowed_mentions).toEqual({ parse: [] });
  expect(message.embeds[0]!.fields[0]!.value).toBe("\\- \\[hi\\]\\(https\\://evil.example\\) \\*\\*b\\*\\* \\<@1\\>");
});

test("takes secrets out of error reports", () => {
  const text = scrub("fetch https://hooks.slack.com/services/T0/B0/xyz failed for jo@example.com with ghu_abcDEF1234567890abcdef Bearer abc");
  expect(text).toBe("fetch [url] failed for [email] with [token] Bearer [secret]");
});

test("shows the not-found page for an unknown address", async () => {
  const res = await visit("/no-such-page");
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(await res.text()).toContain("This page doesn’t exist");
});

const runNow = (headers = {}) => api("POST", "/schedules/nightly/run", undefined, headers);
const reasonFor = async (res: Response) => ((await res.json()) as { error: string }).error;

test("Run now starts a job once, keeps its next start and sends no alerts", async () => {
  await create();
  const { next } = (await list()).schedules[0]!;
  expect((await runNow()).status).toBe(200);
  expect(dispatches()).toBe(1);
  expect(await reasonFor(await runNow())).toBe("nightly is already running");
  run = { status: "queued", conclusion: null };
  await tick();
  await webhook(77, "failure");
  const now = await list();
  expect(now.runs).toHaveLength(1);
  expect(now.runs[0]).toMatchObject({ manual: true, state: "done", conclusion: "failure" });
  expect(now.schedules[0]!.next).toBe(next);
  expect(dispatches()).toBe(1);
  expect(alerts).toEqual([]);
});

test("a job still starts on time after Run now", async () => {
  await create();
  await runNow();
  await webhook(77, "success");
  await makeDue();
  expect(dispatches()).toBe(2);
  expect((await list()).runs.map((r) => r.manual)).toEqual([true, false]);
});

test("Run now tries once, and says why it didn't work", async () => {
  await create();
  dispatch = () => Response.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, { status: 422 });
  expect((await runNow()).status).toBe(422);
  dispatch = down;
  expect(await reasonFor(await runNow())).toBe("GitHub said 502");
  await tick();
  expect(dispatches()).toBe(2);
  const { runs } = await list();
  expect(runs.map((r) => r.conclusion)).toEqual(["missed", "missed"]);
  expect(runs.map((r) => r.fix)).toContain('Add workflow_dispatch under "on" in nightly.yml');
  expect(alerts).toEqual([]);
});

test("Run now is refused when it could be mistaken for a scheduled start", async () => {
  await create();
  await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("UPDATE schedules SET next_slot = ?", Date.now() + 60_000));
  expect(await reasonFor(await runNow())).toContain("about to start by itself");
  dispatch = down;
  await makeDue();
  // Another job that uses the same file.
  await api("PUT", "/schedules/second", { workflow: "nightly.yml", ref: "main", cron: "0 2 * * *" });
  await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("UPDATE schedules SET next_slot = ?", Date.now() + 9_000_000));
  expect(await reasonFor(await api("POST", "/schedules/second/run"))).toContain("already starting nightly.yml");
  expect(dispatches()).toBe(1);
});

test("Run now needs write access, our own page and a real job, and has a limit", async () => {
  await create();
  expect((await runNow({ origin: "https://evil.example" })).status).toBe(403);
  expect((await runNow({ cookie: "" })).status).toBe(401);
  expect((await api("GET", "/schedules/nightly/run")).status).toBe(405);
  expect((await api("POST", "/schedules/missing/run")).status).toBe(422);
  push = false;
  expect((await runNow()).status).toBe(404);
  push = true;
  expect(dispatches()).toBe(0);
  dispatch = down;
  for (let i = 0; i < 10; i++) await runNow();
  expect(await reasonFor(await runNow())).toContain("up to 10 times an hour");
  expect(dispatches()).toBe(10);
});

test("a Run now that was cut off isn't started again", async () => {
  await create();
  await runInDurableObject(stub(), (_, state) =>
    void state.storage.sql.exec("INSERT INTO runs (schedule, slot, workflow, ref, timezone, attempts, next_check, manual) VALUES ('nightly', 1, 'nightly.yml', 'main', 'UTC', 1, 0, 1)"));
  await tick();
  expect(dispatches()).toBe(0);
  expect((await list()).runs[0]).toMatchObject({ state: "done", conclusion: "missed", error: "Tockodile was interrupted" });
});

test("repositories set up before Run now still work", async () => {
  await create();
  await runInDurableObject(stub(), (_, state) => {
    state.storage.sql.exec("ALTER TABLE runs DROP COLUMN manual");
    state.storage.sql.exec("INSERT INTO runs (schedule, slot, workflow, ref, timezone, state, conclusion, next_check) VALUES ('nightly', 1, 'nightly.yml', 'main', 'UTC', 'done', 'success', 0)");
  });
  await runInDurableObject(stub(), (_, state) => state.abort("restart")).catch(() => {});
  expect((await list()).runs[0]).toMatchObject({ conclusion: "success", manual: false });
});

test("a busy job doesn't push a quiet one's last result off the page", async () => {
  await create();
  await api("PUT", "/schedules/busy", { workflow: "nightly.yml", ref: "main", cron: "*/5 * * * *" });
  await runInDurableObject(stub(), (_, state) => {
    const add = (name: string, slot: number) =>
      state.storage.sql.exec("INSERT INTO runs (schedule, slot, workflow, ref, timezone, state, conclusion, next_check) VALUES (?, ?, 'nightly.yml', 'main', 'UTC', 'done', 'success', 0)", name, slot);
    add("nightly", 1);
    for (let i = 2; i < 80; i++) add("busy", i);
  });
  const { runs } = await list();
  expect(runs).toHaveLength(11);
  expect(runs.at(-1)!.schedule).toBe("nightly");
});

test("shows the next starts of a schedule before it's saved", async () => {
  const preview = (query: string, headers: Record<string, string> = { cookie }) => visit(`/api/preview?${query}`, headers);
  const { next } = (await (await preview("cron=0+9+*+*+*&timezone=Europe/London")).json()) as { next: string[] };
  expect(next).toHaveLength(3);
  expect(next[0]).toBe(new Date(nextSlot("0 9 * * *", "Europe/London", Date.now())).toISOString());
  expect(await reasonFor(await preview("cron=*+*+*+*+*&timezone=UTC"))).toBe("Runs must be at least 5 minutes apart");
  expect((await preview("")).status).toBe(400);
  expect((await preview("cron=0+9+*+*+*&timezone=UTC", {})).status).toBe(401);
});

test("passes on where someone heard about us, once, with links and keys taken out", async () => {
  const say = (body: object, headers = {}) => api("POST", "/heard", body, headers);
  const page = async () => (await (await api("GET")).json()) as { asked: boolean };
  expect((await page()).asked).toBe(false);
  expect((await say({ from: "constructor" })).status).toBe(400);
  expect((await say({})).status).toBe(400);
  expect((await say({ from: "ai" }, { origin: "https://evil.example" })).status).toBe(403);
  expect(ops).toEqual([]);

  const words = `a **blog**\n at ${ALERTS} ${"x".repeat(5000)}`;
  expect((await say({ from: "other", words })).status).toBe(204);
  expect((await say({ from: "ai" })).status).toBe(204);
  expect((await page()).asked).toBe(true);
  expect(ops).toHaveLength(1);
  expect(ops[0]).toMatchObject({ title: "👂 Where someone heard about us" });
  const fields = Object.fromEntries(ops[0]!.fields.map((f) => [f.name, f.value]));
  expect(fields).toMatchObject({ Account: "octo", "Heard from": "Somewhere else" });
  expect(fields["In their words"]).toMatch(/^a \\\*\\\*blog\\\*\\\* at \\\[url\\\] x+$/);
  expect(fields["In their words"]!.length).toBeLessThan(120);
  expect(JSON.stringify(ops)).not.toContain(repo);
});

test("a flood of other messages can't push out an answer, and answers have a limit too", async () => {
  const send = (kind: "error" | "heard") => opsStub(env).notify({ kind, title: kind });
  for (let i = 0; i < 32; i++) await send("error");
  expect(ops).toHaveLength(30);
  expect((await api("POST", "/heard", { from: "ai" })).status).toBe(204);
  expect(ops).toHaveLength(31);
  expect(ops[30]).toMatchObject({ title: "👂 Where someone heard about us" });
  for (let i = 0; i < 32; i++) await send("heard");
  expect(ops).toHaveLength(60);
});

test("skipping the question is remembered and tells nobody", async () => {
  await api("POST", "/heard", { from: "skipped" });
  await api("POST", "/heard", { from: "search" });
  expect(ops).toEqual([]);
});

/** Makes the daily check due, then fires the alarm. */
async function checkInstalled() {
  await runInDurableObject(stub(), (_, state) => {
    state.storage.kv.put("installed", { ...state.storage.kv.get<object>("installed"), next: Date.now() - 1000 });
  });
  await runDurableObjectAlarm(stub());
}

test("forgets a repository after three daily checks in a row find the App gone", async () => {
  await create();
  const kept = async () => (await runInDurableObject(stub(), (_, state) => state.storage.sql.exec("SELECT name FROM schedules").toArray())).length;
  const gone = () => Response.json({ message: "Not Found" }, { status: 404 });
  installation = gone;
  await checkInstalled();
  await checkInstalled();
  // Neither an outage nor our own credentials being refused counts as gone.
  for (const status of [502, 401]) {
    installation = () => new Response("{}", { status });
    await checkInstalled();
  }
  installation = () => Response.json({ id: 5 });
  await checkInstalled();
  installation = gone;
  await checkInstalled();
  await checkInstalled();
  expect(await kept()).toBe(1);
  await checkInstalled();
  expect(await kept()).toBe(0);
  await runInDurableObject(stub(), async (_, state) => {
    for (const key of ["repo", "alerts", "keys", "installed"]) expect(state.storage.kv.get(key)).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

test("changing a job's time can't start it again within five minutes", async () => {
  const start = Math.ceil(Date.now() / 3600_000) * 3600_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  cookie = await signIn();
  const at = (minute: number) => create({ cron: `${minute} * * * *` });
  await at(1);
  clock.mockReturnValue(start + 60_000);
  await runDurableObjectAlarm(stub());
  expect(dispatches()).toBe(1);
  const next = async (minute: number) => Date.parse(((await (await at(minute)).json()) as { next: string }).next) - start;
  expect(await next(2)).toBe(62 * 60_000);
  expect(await next(5)).toBe(65 * 60_000);
  expect(await next(6)).toBe(6 * 60_000);
});

test("jobs in one repository can only be saved so often", async () => {
  await runInDurableObject(stub(), (_, state) => state.storage.kv.put("saves", Array(39).fill(Date.now())));
  expect((await create()).status).toBe(200);
  expect((await create()).status).toBe(422);
  await runInDurableObject(stub(), (_, state) => state.storage.kv.put("saves", Array(40).fill(Date.now() - 3600_000)));
  expect((await create()).status).toBe(200);
});

test("customers can't use up the messages about our own faults", async () => {
  for (let i = 0; i < 40; i++) await opsStub(env).notify({ kind: "schedule", title: "New schedule" });
  expect(ops).toHaveLength(30);
  await opsStub(env).notify({ kind: "outage", title: "GitHub isn't starting jobs", key: "start:x" });
  await opsStub(env).notify({ kind: "error", title: "Something broke", key: "error:x" });
  await opsStub(env).notify({ kind: "funnel", title: "Where people stop" });
  expect(ops).toHaveLength(33);
});

test("signing out cancels the GitHub token", async () => {
  const out = (headers: Record<string, string>) => exports.default.fetch("https://x/logout", { method: "POST", redirect: "manual", headers });
  expect((await out({ cookie, origin: "https://evil.example" })).status).toBe(403);
  expect((await out({ origin: "https://x" })).status).toBe(303);
  expect(cancelled).toEqual([]);
  const res = await out({ cookie, origin: "https://x" });
  expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-session=; .*Max-Age=0/)]);
  await vi.waitFor(() => expect(cancelled).toEqual([{ authorization: `Basic ${btoa("client:client-secret")}`, token: "user-token" }]));
});
