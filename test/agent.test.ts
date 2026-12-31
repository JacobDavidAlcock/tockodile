import { createHmac } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import { clientIp } from "../src/agent";
import { hash, newKey } from "../src/keys";
import { opsStub } from "../src/ops";
import skillSource from "../plugins/tockodile/skills/schedule-github-actions/SKILL.md?raw";
import registryEntry from "../server.json";

const OWN = "https://hooks.slack.com/services/T0/B0/person";
const AGENTS = "https://discord.com/api/webhooks/1/agent-wxyz";
const DAY = 24 * 3600_000;

let count = 0;
let repo: string;
let repoId: number;
let push: boolean;
let installed: boolean;
/** The GitHub ID of whoever has the username "jo" now. */
let jo: number;
let webhookStatus: number;
let githubStatus: number | null;
let posted: { url: string; text: string }[];
let ops: { title: string; fields: { name: string; value: string }[] }[];
let cookie: string;
let ip: string;

beforeEach(async () => {
  count++;
  repo = `octo/agent-${count}`;
  repoId = 5000 + count;
  ip = `10.0.0.${count}`;
  [push, installed, webhookStatus, githubStatus, posted, ops] = [true, true, 200, null, [], []];
  jo = 42;
  await runInDurableObject(opsStub(env), (_, state) => void state.storage.sql.exec("DELETE FROM sent"));
  // Restored here, not after each test, so that messages sent late never reach the real network.
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === "https://discord.com/api/webhooks/ops") {
      ops.push(...JSON.parse(String(init!.body)).embeds);
      return new Response(null, { status: 204 });
    }
    if (url === OWN || url === AGENTS) {
      const { text, content } = JSON.parse(String(init!.body));
      if (webhookStatus === 200) posted.push({ url, text: text ?? content });
      return new Response("ok", { status: webhookStatus });
    }
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "user-token" });
    if (url.endsWith("/user")) return Response.json({ login: "jo", id: 42 });
    if (githubStatus) return Response.json({ message: "Broken" }, { status: githubStatus });
    if (url.endsWith(`/repos/${repo}`)) return Response.json({ id: repoId, full_name: repo, default_branch: "main", archived: false, permissions: { push } });
    if (url.endsWith("/installation")) return installed ? Response.json({ id: 5 }) : Response.json({ message: "Not Found" }, { status: 404 });
    if (url.endsWith("/access_tokens")) return Response.json({ token: "t" }, { status: 201 });
    if (url.endsWith("/collaborators/jo/permission")) return Response.json({ permission: push ? "write" : "read", user: { id: jo } });
    if (url.includes("/actions/workflows?")) return Response.json({ workflows: [] });
    if (url.endsWith("/workflows/nightly.yml")) return Response.json({ id: 1 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  cookie = (await signIn()).cookie;
});

type Data = Record<string, any>;
const go = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(`https://x${path}`, { redirect: "manual", ...init, headers: { "cf-connecting-ip": ip, ...(init.headers as object) } });
async function read(res: Response | Promise<Response>) {
  const r = await res;
  return { status: r.status, data: (r.status === 204 ? null : await r.json()) as Data };
}
const cookiePair = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
async function signIn(next = "") {
  const start = await go(`/login${next}`);
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const end = await go(`/auth/callback?code=good&state=${state}`, { headers: { cookie: cookiePair(start, "__Host-signin") } });
  return { cookie: cookiePair(end, "__Host-session"), to: end.headers.get("location") };
}
const nightly = { name: "nightly", workflow: "nightly.yml", ref: "main", cron: "0 2 * * *", timezone: "Europe/London" };
const proposal = (extra: object = {}) => ({ repo, client: "Claude Code", schedules: [nightly], ...extra });
const propose = (extra: object = {}) => read(go("/api/setups", { method: "POST", body: JSON.stringify(proposal(extra)) }));
/** Proposes, and returns the parts that later steps need. */
async function proposed(extra: object = {}) {
  const { status, data } = await propose(extra);
  expect(status).toBe(201);
  return { id: new URL(data.approval_url).pathname.split("/")[2]!, token: data.poll_token as string, ...data } as Data & { id: string; token: string };
}
const person = (method: string, path: string, body?: object, headers: object = {}) =>
  read(go(path, { method, body: body && JSON.stringify(body), headers: { cookie, origin: "https://x", ...headers } }));
const view = (id: string) => person("GET", `/api/setups/${id}`);
const approve = (id: string, body: object = { url: OWN }, headers = {}) => person("POST", `/api/setups/${id}/approve`, body, headers);
const poll = (token: string) => read(go("/api/setups/status", { headers: { authorization: `Bearer ${token}` } }));
const agent = (key: string, method = "GET", name = "", body?: object | string) =>
  read(go(`/api/schedules${name && `/${name}`}`, { method, body: typeof body === "object" ? JSON.stringify(body) : body, headers: { authorization: `Bearer ${key}` } }));
async function getKey() {
  const { id, token } = await proposed();
  expect((await approve(id)).status).toBe(200);
  const { data } = await poll(token);
  expect(data.key).toMatch(/^tock_/);
  return data.key as string;
}
const repoState = (id = repoId) => runInDurableObject(env.REPO.get(env.REPO.idFromName(String(id))), (_, state) => ({
  keys: state.storage.kv.get<Data[]>("keys"), alerts: state.storage.kv.get("alerts"),
}));
const setupState = (id: string) => runInDurableObject(env.SETUP.get(env.SETUP.idFromString(id)), (_, state) => state.storage.kv.get("setup"));
const uninstall = () => {
  const body = JSON.stringify({ action: "deleted", repositories: [{ id: repoId }] });
  return go("/github/webhook", {
    method: "POST", body,
    headers: { "x-github-event": "installation", "x-hub-signature-256": `sha256=${createHmac("sha256", "webhook-secret").update(body).digest("hex")}` },
  });
};

test("an agent proposes, a person approves, and the agent gets a key once", async () => {
  const setup = await proposed();
  expect(setup.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  expect(setup.next_steps.join(" ")).toContain("workflow_dispatch");
  expect((await poll(setup.token)).data).toMatchObject({ status: "pending" });
  expect(await repoState()).toEqual({ keys: undefined, alerts: undefined });

  const { data } = await view(setup.id);
  expect(data).toMatchObject({ login: "jo", repo, client: "Claude Code", code: setup.code, access: true, installed: true, alertsNow: null, alertsProposed: null, state: "pending" });
  expect(data.schedules).toEqual([{ ...nightly, next: expect.any(String), replaces: false }]);

  const done = await approve(setup.id);
  expect(done.data).toEqual({ state: "approved", asked: false, results: [{ name: "nightly", next: expect.any(String) }] });
  const first = (await poll(setup.token)).data;
  expect(first).toMatchObject({ status: "approved", repo });
  const second = (await poll(setup.token)).data;
  expect(second.status).toBe("approved");
  expect(second.key).toBeUndefined();

  expect((await agent(first.key)).data).toMatchObject({ repo, alerts: "Slack", schedules: [{ name: "nightly" }] });
  expect((await agent(first.key, "PUT", "nightly", { ...nightly, cron: "30 3 * * *" })).status).toBe(200);
  expect((await agent(first.key, "PUT", "second", nightly)).status).toBe(200);
  expect((await agent(first.key, "DELETE", "nightly")).status).toBe(200);
  expect((await agent(first.key, "DELETE", "nightly")).status).toBe(404);
  const { schedules } = (await agent(first.key)).data;
  expect(schedules.map((s: Data) => s.name)).toEqual(["second"]);
});

test("two agents polling at once can't both get the key", async () => {
  const { id, token } = await proposed();
  await approve(id);
  const replies = await Promise.all([poll(token), poll(token), poll(token)]);
  expect(replies.filter((r) => r.data.key)).toHaveLength(1);
});

test("stores only a hash of the key, and drops the proposal once it's decided", async () => {
  const { id, token } = await proposed({ alerts: AGENTS });
  expect(JSON.stringify(await setupState(id))).not.toContain(token.split("_")[2]);
  await approve(id, {});
  const before = JSON.stringify([await setupState(id), await repoState()]);
  expect(before).not.toContain("tock_");
  expect(JSON.stringify(await setupState(id))).not.toMatch(/agent-wxyz|nightly\.yml/);
  const { key } = (await poll(token)).data;
  const after = JSON.stringify([await setupState(id), await repoState()]);
  expect(after).not.toContain(key);
  expect(after).toContain(hash(key));

  const rejected = await proposed({ alerts: AGENTS });
  await person("POST", `/api/setups/${rejected.id}/reject`);
  expect(JSON.stringify(await setupState(rejected.id))).not.toMatch(/agent-wxyz|nightly/);
});

test("a setup expires after 24 hours and deletes itself", async () => {
  const { id, token } = await proposed();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + DAY - 60_000);
  cookie = (await signIn()).cookie;
  expect((await approve(id)).status).toBe(409); // Too late for the agent to collect a key.
  clock.mockReturnValue(now + DAY + 1000);
  cookie = (await signIn()).cookie;
  expect((await view(id)).status).toBe(404);
  expect((await approve(id)).status).toBe(404);
  expect((await poll(token)).status).toBe(404);
  clock.mockRestore();
  expect(await runDurableObjectAlarm(env.SETUP.get(env.SETUP.idFromString(id)))).toBe(true);
  expect(await setupState(id)).toBeUndefined();
});

test("guessed IDs and tokens get nowhere", async () => {
  const { id, token } = await proposed();
  const other = await proposed();
  expect((await view("a".repeat(64))).status).toBe(404);
  expect((await view(id.slice(0, -1) + (id.endsWith("0") ? "1" : "0"))).status).toBe(404);
  for (const bad of ["", "x", `tset_${id}_${"0".repeat(64)}`, `tset_${"a".repeat(64)}_${"0".repeat(64)}`, `tset_${id}_${other.token.split("_")[2]}`, token + "0"]) {
    expect((await poll(bad)).status).toBe(404);
  }
  // The approval page never gets the token.
  expect(JSON.stringify((await view(id)).data)).not.toContain(token);
});

test("a decided setup can't be used again", async () => {
  const { id, token } = await proposed();
  expect((await approve(id)).status).toBe(200);
  expect((await approve(id)).status).toBe(409);
  expect((await person("POST", `/api/setups/${id}/reject`)).status).toBe(409);
  expect((await repoState()).keys).toHaveLength(1);
  expect((await view(id)).data).toMatchObject({ state: "approved", results: [{ name: "nightly" }] });

  const second = await proposed();
  expect((await person("POST", `/api/setups/${second.id}/reject`)).data).toEqual({ state: "rejected" });
  expect((await approve(second.id)).status).toBe(409);
  expect((await poll(second.token)).data).toMatchObject({ status: "rejected" });
  expect((await poll(token)).data.status).toBe("approved");
});

test("two approvals at once make one key", async () => {
  const { id } = await proposed();
  const statuses = (await Promise.all([approve(id), approve(id)])).map((r) => r.status).sort();
  expect(statuses).toEqual([200, 409]);
  expect((await repoState()).keys).toHaveLength(1);
});

test("only a signed-in person who can write to the repository can approve", async () => {
  const { id } = await proposed();
  expect((await approve(id, {}, { cookie: "" })).status).toBe(401);
  push = false;
  expect((await approve(id)).status).toBe(404);
  const { data } = await view(id);
  expect(data.access).toBe(false);
  expect(data).not.toHaveProperty("schedules");
  expect(data).not.toHaveProperty("installed");
  expect(data).not.toHaveProperty("alertsNow");
  expect(await repoState()).toEqual({ keys: undefined, alerts: undefined });
});

test("approving from another site is refused", async () => {
  const { id } = await proposed();
  expect((await approve(id, {}, { origin: "https://evil.example" })).status).toBe(403);
  expect((await approve(id, {}, { origin: "null" })).status).toBe(403);
  expect((await person("POST", `/api/setups/${id}/reject`, {}, { origin: "https://evil.example" })).status).toBe(403);
  // A key or poll token isn't a session.
  const key = newKey(env, repoId);
  expect((await approve(id, {}, { cookie: "", authorization: `Bearer ${key}` })).status).toBe(401);
  expect((await view(id)).data.state).toBe("pending");
});

test("the App has to be installed first", async () => {
  installed = false;
  const { id } = await proposed();
  expect((await view(id)).data).toMatchObject({ access: true, installed: false });
  expect((await approve(id)).status).toBe(409);
  installed = true;
  expect((await approve(id)).status).toBe(200);
});

test("alerts: the person's webhook wins, and an agent can't replace one that's there", async () => {
  const broken = await proposed();
  webhookStatus = 404;
  expect((await approve(broken.id)).status).toBe(422);
  expect((await repoState()).keys).toBeUndefined();
  webhookStatus = 200;
  // Nobody has to add one before their jobs can start.
  const none = await proposed();
  expect((await approve(none.id, {})).status).toBe(200);
  expect((await repoState()).alerts).toBeUndefined();

  const first = await proposed({ alerts: AGENTS });
  const { data } = await view(first.id);
  expect(data.alertsProposed).toEqual({ service: "Discord", ending: "wxyz" });
  expect(JSON.stringify(data)).not.toContain(AGENTS);
  expect((await approve(first.id, {})).status).toBe(200);
  expect((await repoState()).alerts).toBe(AGENTS);

  const typed = await proposed({ alerts: AGENTS });
  await approve(typed.id, { url: OWN });
  expect((await repoState()).alerts).toBe(OWN);
  const later = await proposed({ alerts: AGENTS });
  await approve(later.id, {});
  expect((await repoState()).alerts).toBe(OWN);
});

test("one bad schedule doesn't stop the others, and the agent hears why", async () => {
  const { id, token } = await proposed({ schedules: [nightly, { ...nightly, name: "gone", workflow: "gone.yml" }] });
  const { status, data } = await approve(id);
  expect(status).toBe(200);
  expect(data.results).toEqual([{ name: "nightly", next: expect.any(String) }, { name: "gone", error: expect.stringContaining("gone.yml") }]);
  const report = (await poll(token)).data;
  expect(report.message).toContain("weren't saved");
  expect(report.key).toMatch(/^tock_/);
});

test("if GitHub breaks during approval, the person can try again", async () => {
  const { id } = await proposed();
  githubStatus = 502;
  expect((await approve(id)).status).toBe(502);
  githubStatus = null;
  expect((await approve(id)).status).toBe(200);
});

test("a key works for its own repository only", async () => {
  const key = await getKey();
  const [, id, rest] = key.split("_");
  for (const bad of ["", "tock_", `tock_${Number(id) + 1}_${rest}`, `tock_${id}_${"0".repeat(80)}`, `tock_0${id}_${rest}`, key + "0", key.toUpperCase()]) {
    expect((await agent(bad)).status).toBe(401);
  }
  // Correctly signed, but never given out.
  expect((await agent(newKey(env, repoId))).status).toBe(401);
  // Keys can't use the routes for people.
  expect((await read(go(`/api/repos/${repo}`, { headers: { authorization: `Bearer ${key}` } }))).status).toBe(401);
  expect((await read(go(`/api/repos/${repo}/alerts`, { method: "PUT", body: "{}", headers: { authorization: `Bearer ${key}`, origin: "https://x" } }))).status).toBe(401);
  // Nor a poll token.
  expect((await agent((await proposed()).token)).status).toBe(401);
});

test("agents never see the webhook URL or other keys", async () => {
  const key = await getKey();
  const text = JSON.stringify((await agent(key)).data);
  expect(text).not.toContain("hooks.slack.com");
  expect(text).not.toContain("keys");
  expect(text).not.toContain(hash(key));
});

test("people can see and revoke keys, and a revoked key stops working", async () => {
  const key = await getKey();
  await agent(key);
  const { data } = await person("GET", `/api/repos/${repo}`);
  expect(data.keys).toEqual([{ id: expect.any(String), client: "Claude Code", by: "jo", created: expect.any(String), used: expect.any(String), collected: true }]);
  const path = `/api/repos/${repo}/keys/${data.keys[0].id}`;
  push = false;
  expect((await person("DELETE", path)).status).toBe(404);
  push = true;
  expect((await person("DELETE", path, undefined, { origin: "https://evil.example" })).status).toBe(403);
  expect((await agent(key)).status).toBe(200);
  expect((await person("DELETE", path)).status).toBe(204);
  expect((await person("DELETE", path)).status).toBe(404);
  for (const method of ["GET", "DELETE"]) expect((await agent(key, method, method === "GET" ? "" : "nightly")).status).toBe(401);
  expect((await agent(key, "PUT", "nightly", nightly)).status).toBe(401);
});

test("a key revoked or uninstalled before it's collected is never made", async () => {
  const revoked = await proposed();
  await approve(revoked.id);
  const [reserved] = (await person("GET", `/api/repos/${repo}`)).data.keys;
  expect(reserved.collected).toBe(false);
  await person("DELETE", `/api/repos/${repo}/keys/${reserved.id}`);
  expect((await poll(revoked.token)).data.key).toBeUndefined();

  const gone = await proposed();
  await approve(gone.id);
  await uninstall();
  expect((await poll(gone.token)).data.key).toBeUndefined();
  expect(await repoState()).toEqual({ keys: undefined, alerts: undefined });
});

test("uninstalling deletes keys, and keys that are never collected lapse", async () => {
  const key = await getKey();
  await uninstall();
  expect((await agent(key)).status).toBe(401);
  expect((await repoState()).keys).toBeUndefined();

  const { id } = await proposed();
  await approve(id);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + DAY + 1000);
  cookie = (await signIn()).cookie;
  expect((await person("GET", `/api/repos/${repo}`)).data.keys).toEqual([]);
});

test("a repository can have up to ten keys", async () => {
  for (let i = 0; i < 10; i++) {
    ip = `10.1.${count}.${i}`;
    await approve((await proposed()).id);
  }
  ip = `10.1.${count}.99`;
  const { status, data } = await approve((await proposed()).id);
  expect(status).toBe(422);
  expect(data.error).toContain("up to 10 agent keys");
});

test("signing in only leads back to a setup page or the app", async () => {
  const id = "a".repeat(64);
  expect((await signIn(`?next=/setup/${id}`)).to).toBe(`/setup/${id}`);
  for (const bad of [
    "https://evil.example", "//evil.example", "/\\evil.example", `/setup/${id}/../../x`, `//evil.example/setup/${id}`, `/setup/${id}%0a`, `/setup/${id}?x=//evil.example`,
    "/setup/short", "/logout", "javascript:alert(1)", `https://evil.example/setup/${id}`,
  ]) expect((await signIn(`?next=${encodeURIComponent(bad)}`)).to).toBe("/app");
  expect((await signIn(`?next=/setup/${id}%0a`)).to).toBe("/app");
  for (const ours of ["/install", "/app?setup_action=request"]) expect((await signIn(`?next=${encodeURIComponent(ours)}`)).to).toBe(ours);
  for (const bad of ["/install/../logout", "/install?x=1", "/install#x", "//install", "/app?setup_action=request&signin=failed", "/app?next=//evil.example"]) {
    expect((await signIn(`?next=${encodeURIComponent(bad)}`)).to).toBe("/app");
  }
});

test("bad proposals are refused with a reason", async () => {
  const bad: [object, string][] = [
    [{ repo: "nope" }, "repo"], [{ repo: "octo/.." }, "repo"], [{ repo: "../x" }, "repo"], [{ repo: "a/b/c" }, "repo"], [{ repo: 5 }, "repo"],
    [{ client: "" }, "client"], [{ client: "<>" }, "client"], [{ client: {} }, "client"],
    [{ alerts: "https://evil.example/hook" }, "alerts"], [{ alerts: "http://169.254.169.254/" }, "alerts"], [{ alerts: 5 }, "alerts"],
    [{ alerts: `https://hooks.slack.com/services/${"x".repeat(500)}` }, "alerts"],
    [{ schedules: [] }, "schedules"], [{ schedules: "x" }, "schedules"], [{ schedules: Array(21).fill(nightly) }, "schedules"], [{ schedules: [null] }, "name"],
    [{ schedules: [nightly, nightly] }, "Two schedules"], [{ schedules: [{ ...nightly, name: "a b" }] }, "name"],
    [{ schedules: [{ ...nightly, cron: "* * * * *" }] }, "5 minutes"], [{ schedules: [{ ...nightly, cron: " ".repeat(300) }] }, "too long"],
    [{ schedules: [{ ...nightly, workflow: "../x.yml" }] }, "workflow"], [{ schedules: [{ ...nightly, ref: "main\u202Egnp" }] }, "ref"],
  ];
  for (const [i, [extra, reason]] of bad.entries()) {
    ip = `10.2.${count}.${i}`;
    const { status, data } = await propose(extra);
    expect([status, data.error]).toEqual([400, expect.stringContaining(reason)]);
  }
  ip = `10.3.${count}.1`;
  const { id } = await proposed({ client: "Claude <b>Code</b>\n\u202E verified by GitHub".repeat(3) });
  expect((await view(id)).data.client).toMatch(/^[\w .-]{1,40}$/);
});

test("refuses bodies that are too big or aren't JSON objects", async () => {
  const post = (body: BodyInit, headers = {}) => read(go("/api/setups", { method: "POST", body, headers }));
  expect((await post("x".repeat(33 * 1024))).status).toBe(413);
  const stream = new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(8 * 1024)); }, // Endless, with no Content-Length.
  });
  expect((await post(stream)).status).toBe(413);
  for (const body of ["", "nope", "[]", "null", "5"]) expect((await post(body)).status).toBe(400);
  const key = await getKey();
  expect((await agent(key, "PUT", "nightly", "x".repeat(33 * 1024))).status).toBe(413);
});

test("limits proposals by address, before doing any work", async () => {
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push((await propose({ repo: "bad" })).status);
  expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
  expect(statuses.at(-1)).toBe(429);
  ip = "10.9.9.9";
  expect((await propose()).status).toBe(201);
});

test("counts a whole IPv6 /64 as one address", () => {
  const at = (address: string) => clientIp(new Request("https://x", { headers: { "cf-connecting-ip": address } }));
  expect(at("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
  expect(at("2001:db8:1:2::9")).toBe("2001:db8:1:2");
  expect(at("2001:db8::9")).toBe("2001:db8:0:0");
  expect(at("1.2.3.4")).toBe("1.2.3.4");
});

test("tells the monitor channel about setups by account and agent, and nothing private", async () => {
  const { id, token } = await proposed({ alerts: AGENTS });
  await proposed(); // At most one of these an hour.
  await approve(id, {});
  const { key } = (await poll(token)).data;
  await person("POST", `/api/setups/${(await proposed()).id}/reject`);
  const [first] = (await person("GET", `/api/repos/${repo}`)).data.keys;
  await person("DELETE", `/api/repos/${repo}/keys/${first.id}`);
  await vi.waitFor(() => expect(ops.map((e) => e.title).sort()).toEqual([
    "✅ An AI agent's setup was approved",
    "🔑 An AI agent's access was removed",
    "🚫 An AI agent's setup was turned down",
    "🤖 An AI agent wants to set up schedules",
  ]));
  for (const e of ops) {
    expect(e.fields).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Account", value: "octo" }), expect.objectContaining({ name: "Agent calls itself", value: "Claude Code" })]));
  }
  for (const secret of [repo, `agent-${count}`, "nightly", "wxyz", key, id, token]) expect(JSON.stringify(ops)).not.toContain(secret);
});

test("the approval page can't be framed, cached or leak its address", async () => {
  const res = await go(`/setup/${"a".repeat(64)}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.text()).toContain("/setup.js");
  expect((await go("/setup/nope")).status).toBe(404);
});

// ── MCP ──

const rpc = (message: unknown, headers: object = {}) =>
  go("/mcp", { method: "POST", body: typeof message === "string" ? message : JSON.stringify(message), headers: { "content-type": "application/json", ...headers } });
const ask = async (method: string, params?: object, headers?: object) => read(rpc({ jsonrpc: "2.0", id: 1, method, params }, headers));
const tool = async (name: string, args: object = {}, headers?: object) => {
  const { result } = (await ask("tools/call", { name, arguments: args }, headers)).data;
  return { isError: result.isError ?? false, data: name === "get_docs" ? result.content[0].text : JSON.parse(result.content[0].text) };
};

test("MCP: opens, lists tools and answers pings", async () => {
  const init = (await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).data.result;
  expect(init).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "tockodile" }, capabilities: { tools: {} } });
  expect(init.instructions).toContain("don't open the link yourself");
  expect((await ask("initialize", { protocolVersion: "1999-01-01" })).data.result.protocolVersion).toBe("2025-11-25");
  expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  expect((await ask("ping")).data).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  const { tools } = (await ask("tools/list")).data.result;
  expect(tools.map((t: Data) => t.name)).toEqual(["propose_setup", "check_setup", "list_schedules", "set_schedule", "delete_schedule", "get_docs"]);
  for (const t of tools) expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
});

test("MCP: speaks the 2026 version, and checks its headers", async () => {
  const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const headers = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" };
  expect((await ask("tools/list", { _meta }, headers)).data.result).toMatchObject({ resultType: "complete", cacheScope: "public" });
  expect((await ask("tools/list", { _meta }, { ...headers, "mcp-method": "ping" })).data.error.code).toBe(-32020);
  expect((await ask("tools/list", {}, headers)).data.error.code).toBe(-32602);
  expect((await ask("tools/call", { _meta, name: "get_docs" }, { ...headers, "mcp-method": "tools/call", "mcp-name": "other" })).data.error.code).toBe(-32020);
  expect(await ask("nope", { _meta }, { ...headers, "mcp-method": "nope" })).toMatchObject({ status: 404, data: { error: { code: -32601 } } });
  expect(await ask("ping", undefined, { "mcp-protocol-version": "2099-01-01" })).toMatchObject({ status: 400, data: { error: { code: -32022 } } });
});

test("MCP: refuses malformed requests", async () => {
  expect((await go("/mcp")).status).toBe(405);
  expect((await go("/mcp", { method: "OPTIONS" })).headers.get("access-control-allow-origin")).toBe("*");
  expect((await rpc("{}", { "content-type": "text/plain" })).status).toBe(415);
  expect((await rpc("x".repeat(33 * 1024))).status).toBe(413);
  for (const [body, code] of [["{", -32700], ["[]", -32600], ["{}", -32600], ['{"jsonrpc":"2.0","id":{},"method":"ping"}', -32600], ['{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}', -32602]] as const) {
    expect(await read(rpc(body))).toMatchObject({ status: 400, data: { error: { code } } });
  }
  expect((await ask("nope")).data.error.code).toBe(-32601);
  expect((await ask("tools/call", { name: "nope" })).data.error.code).toBe(-32602);
  expect((await ask("tools/call", { name: "get_docs", arguments: [] })).data.error.code).toBe(-32602);
});

test("MCP: does the whole setup, then manages schedules", async () => {
  expect(await tool("list_schedules")).toMatchObject({ isError: true });
  expect(await tool("propose_setup", { repo })).toMatchObject({ isError: true });
  const { data } = await tool("propose_setup", proposal());
  expect(await tool("check_setup", { poll_token: data.poll_token })).toMatchObject({ isError: false, data: { status: "pending" } });
  await approve(new URL(data.approval_url).pathname.split("/")[2]!);
  const { key } = (await tool("check_setup", { poll_token: data.poll_token })).data;
  expect((await tool("list_schedules", { key })).data.schedules).toHaveLength(1);
  const auth = { authorization: `Bearer ${key}` };
  expect((await tool("set_schedule", { ...nightly, name: "two" }, auth)).isError).toBe(false);
  expect((await tool("set_schedule", { ...nightly, cron: "* * * * *" }, auth)).data.error).toContain("5 minutes");
  expect((await tool("delete_schedule", { name: "two" }, auth)).data).toEqual({ deleted: true });
  expect((await tool("delete_schedule", {}, auth)).isError).toBe(true);
  expect((await tool("get_docs")).data).toContain("workflow_dispatch");
});

test("MCP: ignores the session cookie", async () => {
  const { result } = (await ask("tools/call", { name: "list_schedules", arguments: {} }, { cookie, origin: "https://evil.example" })).data;
  expect(result.isError).toBe(true);
});

// ── What agents read ──

/** A file that Cloudflare serves without running the Worker. */
const file = (path: string) => env.ASSETS.fetch(`https://x${path}`);
const get = (path: string, accept?: string, init: RequestInit = {}) => go(path, { ...init, headers: accept ? { accept } : {} });

test("agents that ask for Markdown get the guide, and browsers get the page", async () => {
  const guide = await (await file("/llms.txt")).text();
  const agents = [
    "text/markdown, text/html, */*", // Claude Code
    "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.8,application/xml;q=0.7,image/webp;q=0.6,*/*;q=0.5", // Cursor
    "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1", // OpenCode
  ];
  for (const path of ["/", "/agents", "/when-to-use"]) {
    for (const accept of agents) {
      const res = await get(path, accept);
      expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("vary")).toContain("Accept");
      expect(await res.text()).toBe(guide);
    }
    for (const accept of ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "*/*", "text/html, text/markdown;q=0.5", "text/markdown;q=0, */*", undefined]) {
      const res = await get(path, accept);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("vary")).toContain("Accept");
      expect(await res.text()).toContain("<!DOCTYPE html>");
    }
    expect((await get(path, undefined, { method: "HEAD" })).status).toBe(200);
  }
  for (const path of ["/index.md", "/agents.md", "/when-to-use.md"]) expect(await (await get(path)).text()).toBe(guide);
  expect((await get("/agents")).headers.get("content-security-policy")).toContain("default-src 'none'");
});

test("the message for the person says what they're agreeing to, and that nothing is scheduled yet", async () => {
  const one = await proposed();
  for (const part of [one.approval_url, one.code, repo, "Nothing is scheduled until you approve", "I also get a key", "a schedule for", "24 hours"]) {
    expect(one.message_for_person).toContain(part);
  }
  expect(one.message_for_person).not.toContain(one.token);
  const two = await proposed({ schedules: [nightly, { ...nightly, name: "second" }] });
  expect(two.message_for_person).toContain("2 schedules for");
  expect(two.message_for_person).toContain("you can add one there, or later");
  expect((await proposed({ alerts: AGENTS })).message_for_person).not.toMatch(/webhook|agent-wxyz/);
});

test("the guide matches what the server does", async () => {
  const guide = await (await file("/llms.txt")).text();
  for (const t of (await ask("tools/list")).data.result.tools as Data[]) if (t.name !== "get_docs") expect(guide).toContain(t.name);
  // The example in the guide works word for word.
  const example = JSON.parse(guide.match(/-d '(\{\n[\s\S]+?\n  \})'/)![1]!);
  const { status, data } = await read(go("/api/setups", { method: "POST", body: JSON.stringify(example) }));
  expect(status).toBe(201);
  for (const field of Object.keys(data)) expect(guide).toContain(`\`${field}\``);
});

test("well-known files point to things that exist", async () => {
  const { skills } = (await (await file("/.well-known/agent-skills/index.json")).json()) as Data;
  const skill = await (await file(skills[0].url)).text();
  expect(skills[0].digest).toBe(`sha256:${hash(skill)}`); // If this fails, run `npm run skill`.
  expect(skill).toBe(skillSource);

  const { entries } = (await (await file("/.well-known/ai-catalog.json")).json()) as Data;
  const card = (await (await file(new URL(entries[0].url).pathname)).json()) as Data;
  const live = (await ask("server/discover")).data.result;
  expect(card.remotes[0].supportedProtocolVersions).toEqual(live.supportedVersions);
  expect([card.version, card.title]).toEqual([live.serverInfo.version, live.serverInfo.title]);
  const { $schema, remotes, ...registry } = registryEntry;
  expect(card).toMatchObject({ ...registry, remotes });
});

/** Moves the clock on, past how long an answer about a key's approver is trusted. */
const later = (ms = 6 * 60_000) => {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
};

test("a key stops working when the person who approved it loses write access, and works again if they get it back", async () => {
  const key = await getKey();
  expect((await agent(key)).status).toBe(200);
  push = false;
  later();
  for (const reply of [agent(key), agent(key, "PUT", "nightly", nightly), agent(key, "DELETE", "nightly")]) expect((await reply).status).toBe(401);
  push = true;
  expect((await agent(key)).data.schedules).toHaveLength(1);
});

test("a key doesn't pass to someone who takes the approver's old username", async () => {
  const key = await getKey();
  jo = 43;
  expect((await agent(key)).status).toBe(401);
});

test("a key doesn't work while GitHub can't say who has access, or once the App is gone", async () => {
  const key = await getKey();
  githubStatus = 502;
  expect((await agent(key)).status).toBe(503);
  githubStatus = null;
  installed = false;
  // A new object, so that it has no token left over.
  await runInDurableObject(env.REPO.get(env.REPO.idFromName(String(repoId))), (_, state) => state.storage.kv.put("repo", { id: repoId, name: repo }));
  later(60 * 60_000);
  expect((await agent(key)).status).toBe(401);
});

test("keys made before we stored the approver's ID still work, and then keep to that person", async () => {
  const key = await getKey();
  await runInDurableObject(env.REPO.get(env.REPO.idFromName(String(repoId))), (_, state) =>
    state.storage.kv.put("keys", state.storage.kv.get<Data[]>("keys")!.map(({ byId, ...k }) => k)));
  expect((await agent(key)).status).toBe(200);
  expect((await repoState()).keys![0]!.byId).toBe(42);
  jo = 43;
  later();
  expect((await agent(key)).status).toBe(401);
});

test("a job can't be called . or .., because the page couldn't delete it", async () => {
  const key = await getKey();
  for (const name of [".", ".."]) {
    expect((await propose({ schedules: [{ ...nightly, name }] })).status).toBe(400);
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_schedule", arguments: { key, ...nightly, name } } };
    const { data } = await read(go("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call) }));
    expect(data.result.isError).toBe(true);
  }
  expect((await agent(key, "PUT", "...", nightly)).status).toBe(200);
  expect((await agent(key)).data.schedules.map((s: Data) => s.name)).toEqual(["...", "nightly"]);
});
