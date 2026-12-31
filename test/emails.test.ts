import { createHmac } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import { problemEmail, welcomeEmail } from "../src/email";
import { DAILY_CAP, mailStub, stopLink, WELCOME_CAP } from "../src/mail";
import { opsStub } from "../src/ops";

const HOOK = "https://hooks.slack.com/services/test";
const DAY = 86_400_000;
type Sent = { from: string; to: string[]; reply_to: string; subject: string; html: string; text: string; headers?: Record<string, string>; key: string };

let count = 0;
let repo: string;
let repoId: number;
let person: { id: number; login: string };
let cookie: string;
let sent: Sent[];
let alerts: number;
let ops: string[];
let emails: () => Response;
let resend: () => Response;
let access: () => Response;
let dispatch: () => Response;

const address = () => `${person.login}@example.com`;
const verified = (extra = {}) => Response.json([{ email: "old@example.com", primary: false, verified: true }, { email: address(), primary: true, verified: true, ...extra }]);

beforeEach(async () => {
  count++;
  [repo, repoId, person] = [`octo/mail-${count}`, 5000 + count, { id: 100 + count, login: `jo${count}` }];
  [sent, alerts, ops] = [[], 0, []];
  emails = verified;
  resend = () => Response.json({ id: "1" });
  access = () => Response.json({ permission: "write", user: { id: person.id } });
  dispatch = () => Response.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, { status: 422 });
  await runInDurableObject(opsStub(env), (_, state) => void state.storage.sql.exec("DELETE FROM sent"));
  await runInDurableObject(mailStub(env), (_, state) => {
    state.storage.kv.delete("cap");
    state.storage.sql.exec("DELETE FROM outbox");
  });
  vi.restoreAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = () => JSON.parse(String(init!.body));
    if (url === "https://api.resend.com/emails") {
      const res = resend();
      if (res.ok) sent.push({ ...body(), key: new Headers(init!.headers).get("idempotency-key")! });
      return res;
    }
    if (url === "https://discord.com/api/webhooks/ops") {
      ops.push(JSON.stringify(body()));
      return new Response(null, { status: 204 });
    }
    if (url === HOOK) {
      alerts++;
      return new Response("ok");
    }
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "user-token" });
    if (url.endsWith("/user/emails")) return emails();
    if (url.endsWith("/user")) return Response.json(person);
    if (url.endsWith(`/repos/${repo}`)) return Response.json({ id: repoId, full_name: repo, default_branch: "main", archived: false, permissions: { push: true } });
    if (url.endsWith("/installation")) return Response.json({ id: 5 });
    if (url.endsWith("/access_tokens")) return Response.json({ token: "t" }, { status: 201 });
    if (url.endsWith(`/collaborators/${person.login}/permission`)) return access();
    if (url.endsWith("/dispatches")) return dispatch();
    if (url.endsWith("/workflows/nightly.yml")) return Response.json({ id: 1 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  cookie = await signIn();
});

const visit = (path: string, init: RequestInit = {}) => exports.default.fetch(`https://x${path}`, { redirect: "manual", ...init });
const pair = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
async function signIn() {
  const start = await visit("/login");
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const end = await visit(`/auth/callback?code=good&state=${state}`, { headers: { cookie: pair(start, "__Host-signin") } });
  expect(end.headers.get("location")).toBe("/app");
  return pair(end, "__Host-session");
}
const api = (method: string, path: string, body?: object) =>
  visit(`/api/repos/${repo}${path}`, { method, headers: { cookie, origin: "https://x" }, body: body && JSON.stringify(body) });
const save = (name = "nightly") => api("PUT", `/schedules/${name}`, { workflow: "nightly.yml", ref: "main", cron: "0 2 * * *" });
const stub = () => env.REPO.get(env.REPO.idFromName(String(repoId)));
const mail = <T>(work: (sql: SqlStorage) => T) => runInDurableObject(mailStub(env), (_, state) => work(state.storage.sql));
const rows = (table: string, where: string) => mail((sql) => sql.exec(`SELECT * FROM ${table} WHERE ${where}`).toArray());
const contact = async () => (await rows("contacts", `repo = ${repoId}`))[0];
/** Background work isn't awaited by a response, so wait for what it should do. */
const settled = () => new Promise((done) => setTimeout(done, 60));
/** Sends everything that's waiting, whatever its next try. */
async function deliver() {
  await settled();
  await mail((sql) => sql.exec("UPDATE outbox SET next_try = 0"));
  await runDurableObjectAlarm(mailStub(env));
}
async function fail() {
  await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("UPDATE schedules SET next_slot = ?", Date.now() - 1000));
  await runDurableObjectAlarm(stub());
  await deliver();
}
/** Signs in, gets the welcome out of the way and saves a job. */
async function ready() {
  await deliver();
  sent.length = 0;
  expect((await save()).status).toBe(200);
  await settled();
}
function webhook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", "webhook-secret").update(body).digest("hex");
  return visit("/github/webhook", { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${signature}` }, body });
}

test("welcomes someone once, then deletes their address", async () => {
  await deliver();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: [address()], from: "Tockodile <hello@tockodile.com>", reply_to: "hello@tockodile.com", subject: "Welcome to Tockodile", key: `welcome-${person.id}` });
  await signIn();
  await deliver();
  expect(sent).toHaveLength(1);
  expect(await rows("outbox", "1")).toEqual([]);
});

test.each([
  ["the person hasn't allowed it", () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 })],
  ["the address isn't verified", () => verified({ verified: false })],
  ["GitHub is down", () => new Response("<html>", { status: 502 })],
])("signing in and saving jobs work with no address, because %s", async (_, reply) => {
  await deliver();
  await mail((sql) => sql.exec("DELETE FROM welcomed WHERE user = ?", person.id));
  sent.length = 0;
  emails = reply;
  await signIn();
  await ready();
  await fail();
  expect(sent).toEqual([]);
  expect(await contact()).toBeUndefined();
  // They get the welcome if they allow it later.
  emails = verified;
  await signIn();
  await deliver();
  expect(sent.map((s) => s.subject)).toEqual(["Welcome to Tockodile"]);
});

test("signing in doesn't wait for GitHub to answer about email", async () => {
  await deliver();
  await mail((sql) => sql.exec("DELETE FROM welcomed WHERE user = ?", person.id));
  let answered = false;
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith("/user/emails")) {
      await new Promise((done) => setTimeout(done, 200));
      answered = true;
    }
    return real(input, init);
  });
  await signIn();
  expect(answered).toBe(false);
  await vi.waitFor(() => expect(answered).toBe(true));
  await deliver();
  expect(sent).toHaveLength(2);
});

test("emails the last person who saved a job when it can't start", async () => {
  await ready();
  await fail();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.to).toEqual([address()]);
  expect(sent[0]!.subject).toBe(`nightly didn't start (${repo})`);
  expect(sent[0]!.text).toContain('What to do: Add workflow_dispatch under "on" in nightly.yml');
  const link = stopLink(env, person.id);
  expect(sent[0]!.headers).toEqual({ "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  expect(sent[0]!.html).toContain(`href="${link}"`);
});

test("emails about a run that fails, but not one that works", async () => {
  dispatch = () => Response.json({ workflow_run_id: 9, html_url: `https://github.com/${repo}/actions/runs/9` });
  const finish = (conclusion: string) =>
    webhook("workflow_run", { action: "completed", workflow_run: { id: 9, conclusion, actor: { login: "tockodile[bot]" } }, repository: { id: repoId, full_name: repo } });
  await ready();
  await fail();
  await finish("success");
  await deliver();
  expect(sent).toEqual([]);
  await runInDurableObject(stub(), (_, state) => void state.storage.sql.exec("UPDATE runs SET state = 'running', slot = slot - 1"));
  await finish("failure");
  await deliver();
  expect(sent[0]!.subject).toBe(`nightly failed (${repo})`);
  expect(sent[0]!.text).toContain(`Open the run on GitHub: https://github.com/${repo}/actions/runs/9`);
});

test("says nothing about Run now", async () => {
  await ready();
  expect((await api("POST", "/schedules/nightly/run")).status).toBe(422);
  await deliver();
  expect(sent).toEqual([]);
});

test("emails only the last person who saved a job", async () => {
  await ready();
  const first = address();
  person = { id: person.id + 100_000, login: `${person.login}-too` };
  cookie = await signIn();
  await ready();
  await fail();
  expect(sent.map((s) => s.to)).toEqual([[address()]]);
  expect(address()).not.toBe(first);
  // Someone with no address still replaces them.
  person = { id: person.id + 100_000, login: `${person.login}-3` };
  emails = () => Response.json([]);
  cookie = await signIn();
  await save();
  await settled();
  expect(await contact()).toBeUndefined();
});

test("a webhook replaces the emails, and deletes the address", async () => {
  await ready();
  expect(await contact()).toMatchObject({ user: person.id, email: address() });
  await api("PUT", "/alerts", { url: HOOK });
  await settled();
  expect(await contact()).toBeUndefined();
  await save("weekly");
  await settled();
  expect(await contact()).toBeUndefined();
  alerts = 0;
  await fail();
  expect(alerts).toBeGreaterThan(0);
  expect(sent).toEqual([]);
});

test("sends at most one a day and five in 30 days for each repository", async () => {
  await ready();
  await fail();
  await fail();
  expect(sent).toHaveLength(1);
  const pass = (ms: number) => mail((sql) => sql.exec("UPDATE emailed SET at = at - ? WHERE repo = ?", ms, repoId));
  for (let day = 1; day <= 7; day++) {
    await pass(DAY);
    await fail();
  }
  expect(sent).toHaveLength(5);
  await pass(24 * DAY);
  await fail();
  expect(sent).toHaveLength(6);
  expect(new Set(sent.map((s) => s.key)).size).toBe(6);
});

test("stops at the daily cap, and tells us once", async () => {
  await ready();
  await runInDurableObject(mailStub(env), (_, state) => state.storage.kv.put("cap", { day: new Date().toISOString().slice(0, 10), sent: DAILY_CAP, told: false }));
  await fail();
  await fail();
  expect(sent).toEqual([]);
  expect(ops.filter((o) => o.includes("daily email limit"))).toHaveLength(1);
  // The next day is a fresh start.
  await runInDurableObject(mailStub(env), (_, state) => state.storage.kv.put("cap", { day: "2020-01-01", sent: DAILY_CAP, told: true }));
  await fail();
  expect(sent).toHaveLength(1);
});

test("welcomes can't use up the emails about problems, and each limit tells us once", async () => {
  await ready();
  const day = new Date().toISOString().slice(0, 10);
  const setCap = (cap: object) => runInDurableObject(mailStub(env), (_, state) => state.storage.kv.put("cap", { day, told: false, ...cap }));
  const welcome = (user: number) => runInDurableObject(mailStub(env), (mail) => mail.welcome(user, address()));
  const told = () => ops.flatMap((o) => o.match(/reached its daily (email limit|limit for welcome emails)/)?.[1] ?? []);

  await setCap({ sent: WELCOME_CAP - 1, welcomes: WELCOME_CAP - 1 });
  for (const user of [9001, 9002, 9003]) await welcome(user);
  await deliver();
  expect(sent.map((s) => s.key)).toEqual(["welcome-9001"]);
  // Someone who missed theirs can still have it another day.
  expect(await rows("welcomed", "user IN (9002, 9003)")).toEqual([]);
  await fail();
  expect(sent).toHaveLength(2);
  expect(told()).toEqual(["limit for welcome emails"]);

  await setCap({ sent: DAILY_CAP, welcomes: WELCOME_CAP, toldWelcomes: true });
  for (const user of [9002, 9003]) await welcome(user);
  await deliver();
  expect(sent).toHaveLength(2);
  expect(told()).toEqual(["limit for welcome emails", "email limit"]);
});

test("problems can use what welcomes leave, and a count from before welcomes had a limit still works", async () => {
  await ready();
  const day = new Date().toISOString().slice(0, 10);
  const cap = () => runInDurableObject(mailStub(env), (_, state) => state.storage.kv.get("cap"));
  await runInDurableObject(mailStub(env), async (mail, state) => {
    state.storage.kv.put("cap", { day, sent: DAILY_CAP - 1, told: false });
    await mail.welcome(9004, address());
  });
  await fail();
  expect(sent.map((s) => s.key)).toEqual([expect.stringMatching(/^problem-/)]);
  expect(await cap()).toMatchObject({ sent: DAILY_CAP, told: false, toldWelcomes: true });
});

test("the link stops emails everywhere, but only when posted to", async () => {
  await ready();
  const path = new URL(stopLink(env, person.id)).pathname;
  const page = await visit(path);
  expect(page.status).toBe(200);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(await page.text()).toContain('<form method="post">');
  expect(await contact()).toBeDefined();

  // As a mail app does it: no cookie and no Origin.
  const done = await visit(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  expect(done.status).toBe(200);
  expect(await done.text()).toContain("stopped the emails");
  expect(await contact()).toBeUndefined();
  await save();
  await fail();
  expect(await contact()).toBeUndefined();
  expect(sent).toEqual([]);
});

test("a made-up stop link does nothing", async () => {
  await ready();
  const path = new URL(stopLink(env, person.id)).pathname;
  const other = path.replace(/\d+-/, `${person.id + 1}-`);
  expect((await visit(other)).status).toBe(404);
  for (const bad of [other, path.slice(0, -1), `/email/stop/${person.id}`]) expect((await visit(bad, { method: "POST" })).status).toBe(403);
  expect(await contact()).toBeDefined();
});

test.each([
  ["can only read it now", () => Response.json({ permission: "read", user: { id: person.id } })],
  ["isn't a collaborator any more", () => Response.json({ message: "Not Found" }, { status: 404 })],
  ["gave up a username that someone else took", () => Response.json({ permission: "admin", user: { id: 1 } })],
])("tells nothing to someone who %s, and deletes their address", async (_, reply) => {
  await ready();
  access = reply;
  await fail();
  expect(sent).toEqual([]);
  expect(await contact()).toBeUndefined();
});

test("waits while GitHub can't say who has access", async () => {
  await ready();
  access = () => new Response("<html>", { status: 502 });
  await fail();
  expect(sent).toEqual([]);
  access = () => Response.json({ permission: "admin", user: { id: person.id } });
  await deliver();
  expect(sent).toHaveLength(1);
});

test("retries with the same key while Resend is down, then gives up and tells us without the address", async () => {
  await ready();
  resend = () => Response.json({ name: "internal_server_error", message: `Couldn't send to ${address()}` }, { status: 500 });
  await fail();
  const [first] = await rows("outbox", `repo = ${repoId}`);
  expect(first!.attempts).toBeGreaterThan(0);
  resend = () => Response.json({ id: "1" });
  await deliver();
  expect(sent.map((s) => s.key)).toEqual([first!.id]);

  await mail((sql) => sql.exec("DELETE FROM emailed WHERE repo = ?", repoId));
  resend = () => { throw new TypeError("network"); };
  await fail();
  for (let i = 0; i < 6; i++) await deliver();
  expect(await rows("outbox", "1")).toEqual([]);
  expect(ops.filter((o) => o.includes("couldn't be sent"))).toHaveLength(1);
  expect(ops.join()).not.toContain(address());
});

test.each([[422, "validation_error"], [429, "monthly_quota_exceeded"]])("doesn't retry when Resend answers %i %s", async (status, name) => {
  await ready();
  resend = () => Response.json({ name, message: `Bad address ${address()}` }, { status });
  await fail();
  expect(await rows("outbox", "1")).toEqual([]);
  expect(ops.join()).toContain(name.replaceAll("_", "\\\\_"));
  expect(ops.join()).not.toContain(address());
  // The job itself was handled as usual.
  expect((await stub().list()).runs[0]).toMatchObject({ state: "done", conclusion: "missed" });
});

test("uninstalling deletes everything about the repository", async () => {
  await ready();
  await fail();
  expect(await rows("emailed", `repo = ${repoId}`)).toHaveLength(1);
  await webhook("installation", { action: "deleted", repositories: [{ id: repoId }] });
  expect(await contact()).toBeUndefined();
  expect(await rows("emailed", `repo = ${repoId}`)).toEqual([]);
});

test("deleting the last job deletes the address", async () => {
  await ready();
  await save("weekly");
  await settled();
  await api("DELETE", "/schedules/nightly");
  await settled();
  expect(await contact()).toBeDefined();
  await api("DELETE", "/schedules/weekly");
  await settled();
  expect(await contact()).toBeUndefined();
});

test("taking back the App's access forgets the person", async () => {
  await ready();
  await webhook("github_app_authorization", { action: "revoked", sender: { id: person.id } });
  expect(await contact()).toBeUndefined();
  expect(await rows("welcomed", `user = ${person.id}`)).toEqual([]);
});

test("escapes what other people wrote, and leaves out links and keys", () => {
  const { html, text, subject } = problemEmail({
    kind: "missed",
    job: `<img src=x onerror="alert('1')">\r\nBcc: a@b.co`,
    repo: "octo/<b>repo</b>",
    link: `javascript:alert(1)`,
    fields: { Reason: `<script>x</script> see https://evil.example/x and ${HOOK} with key re_abcdefgh1234567890abcdef`, Due: "5 Jan \u202e" },
  }, "https://tockodile.com/email/stop/1-x");
  expect(html).not.toMatch(/<img src=x|<b>|<script|javascript:/);
  expect(html).toContain("&lt;b&gt;repo&lt;/b&gt;");
  expect(subject).not.toMatch(/[\r\n]/);
  for (const part of [html, text]) {
    expect(part).not.toMatch(/evil\.example|hooks\.slack|re_abc|\u202e/);
  }
  expect(text).toContain("Open the workflow on GitHub: https://github.com");
});

test("both emails have plain text, and pictures with words", () => {
  for (const { html, text } of [welcomeEmail(), problemEmail({ kind: "failure", job: "a", repo: "o/r" }, "https://x")]) {
    expect(text.length).toBeGreaterThan(200);
    expect(text).not.toContain("<");
    for (const img of html.match(/<img[^>]*>/g)!) expect(img).toContain('alt="Tockodile"');
    expect(html + text).not.toContain("—");
  }
});
