import { createHmac } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import config from "../wrangler.jsonc?raw";
import { today } from "../src/ops";
import { repoStub } from "../src/shared";
import { isPerson, source, type Stats, statsStub } from "../src/stats";

const DAY = 86_400_000;
const ago = (days: number) => today(Date.now() - days * DAY);
const BROWSER = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site", "user-agent": "Mozilla/5.0 Chrome/140" };
let person: { id: number; login: string };
let repoId = 9000;
let discord: { embeds: { title: string; fields: { name: string; value: string }[] }[] }[];

beforeEach(async () => {
  person = { id: 700 + ++repoId, login: "pat" };
  discord = [];
  await sql((db) => ["counts", "people", "savers", "working"].forEach((table) => db.exec(`DELETE FROM ${table}`)));
  vi.restoreAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === env.OPS_WEBHOOK_URL) {
      discord.push(JSON.parse(String(init!.body)));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "user-token" });
    if (url.endsWith("/user")) return Response.json(person);
    if (url.includes("/user/installations/5/repositories")) return Response.json({ total_count: 1, repositories: [found()] });
    if (url.includes("/user/installations")) return Response.json({ total_count: 1, installations: [{ id: 5 }] });
    if (url.endsWith("/repos/octo/counted")) return Response.json(found());
    if (url.endsWith("/installation")) return Response.json({ id: 5 });
    if (url.endsWith("/access_tokens")) return Response.json({ token: "t" }, { status: 201 });
    if (url.endsWith("/workflows/nightly.yml")) return Response.json({ id: 1 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
});

const found = () => ({ id: repoId, full_name: "octo/counted", default_branch: "main", archived: false, permissions: { push: true } });
const sql = <T>(work: (db: SqlStorage, stats: Stats) => T) => runInDurableObject(statsStub(env), (stats, state) => work(state.storage.sql, stats));
const counts = (kind: string) => sql((db) => Object.fromEntries(db.exec<{ name: string; n: number }>("SELECT name, n FROM counts WHERE kind = ?", kind).toArray().map((r) => [r.name, r.n])));
const row = () => sql((db) => db.exec("SELECT * FROM people WHERE user = ?", person.id).toArray()[0]);
const settled = () => new Promise((done) => setTimeout(done, 60));
const go = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
  const res = await exports.default.fetch(`https://x${path}`, { redirect: "manual", ...init, headers });
  await settled();
  return res;
};
const pair = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
async function signIn(extra: Record<string, string> = {}) {
  const start = await go("/login", BROWSER);
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return pair(await go(`/auth/callback?code=good&state=${state}`, { ...BROWSER, ...extra, cookie: pair(start, "__Host-signin") }), "__Host-session");
}
const save = (cookie: string) =>
  go("/api/repos/octo/counted/schedules/nightly", { cookie, origin: "https://x" }, { method: "PUT", body: JSON.stringify({ workflow: "nightly.yml", ref: "main", cron: "0 2 * * *" }) });
function webhook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  return go("/github/webhook", { "x-github-event": event, "x-hub-signature-256": `sha256=${createHmac("sha256", "webhook-secret").update(body).digest("hex")}` }, { method: "POST", body });
}

test("counts page views by page and by the site they came from", async () => {
  expect((await go("/", { ...BROWSER, referer: "https://www.google.com/search?q=secret" })).status).toBe(200);
  await go("/privacy", { ...BROWSER, referer: "https://x/" });
  await go("/blog/github-actions-cron-timezone?utm_source=newsletter", BROWSER);
  await go("/terms", BROWSER);
  expect(await counts("page")).toEqual({ "/": 1, "/privacy": 1, "/blog/github-actions-cron-timezone": 1, "/terms": 1 });
  expect(await counts("source")).toEqual({ "google.com": 1, newsletter: 1, Unknown: 1 });
});

test("doesn't count bots, prefetches, missing pages or redirects", async () => {
  await go("/");
  await go("/", { ...BROWSER, "sec-purpose": "prefetch;prerender" });
  await go("/", { ...BROWSER, "user-agent": "Googlebot/2.1" });
  expect((await go("/blog/nothing-here", BROWSER)).status).toBe(404);
  expect((await go("/blog/github-actions-cron-timezone/", BROWSER)).status).toBe(307);
  await go("/", BROWSER, { method: "HEAD" });
  expect(await counts("page")).toEqual({});
});

test("pages that are counted keep their own headers", async () => {
  for (const path of ["/blog", "/vs", "/contact", "/privacy", "/terms", "/vs/actions-cron"]) {
    const res = await go(path, BROWSER);
    expect(res.status, path).toBe(200);
    expect(res.headers.get("content-security-policy"), path).toContain("default-src 'none'");
    expect(res.headers.get("set-cookie"), path).toBeNull();
    expect(config, path).toContain(`"${path.startsWith("/vs/") ? "/vs/*" : path}"`);
  }
});

test("only a plain site name is kept as the source", () => {
  const from = (referer: string, query = "") => source(new Request(`https://x/${query}`, { headers: { referer } }));
  expect(from("https://news.ycombinator.com/item?id=1")).toBe("news.ycombinator.com");
  expect(from("https://x/blog")).toBeNull();
  expect(from("not a url")).toBe("Unknown");
  expect(from("", "?utm_source=jo@example.com")).toBe("Unknown");
  expect(isPerson(new Request("https://x/", { method: "POST", headers: BROWSER }))).toBe(false);
});

test("made-up sources can't fill the table", async () => {
  await sql((_, stats) => { for (let i = 0; i < 250; i++) stats.visit("/", `s${i}.com`); });
  const sources = await counts("source");
  expect(Object.keys(sources).length).toBeLessThanOrEqual(201);
  expect(sources.Unknown).toBe(50);
});

test("follows someone from signing in to a job that works, with only ID numbers and dates", async () => {
  const cookie = await signIn();
  expect(await row()).toEqual({ user: person.id, seen: today(), signed_in: today(), chose: null, saved: null, worked: null, week: 0, month: 0 });
  await go("/api/repos", { cookie });
  expect(await row()).toMatchObject({ chose: today(), saved: null });
  expect((await save(cookie)).status).toBe(200);
  expect(await row()).toMatchObject({ saved: today(), worked: null });

  await runInDurableObject(repoStub(env, repoId), (_, state) => void state.storage.sql.exec(
    "INSERT INTO runs (schedule, workflow, ref, slot, timezone, state, run_id, dispatched_at, next_check) VALUES ('nightly', 'nightly.yml', 'main', 1, 'UTC', 'running', 55, ?1, ?1)", Date.now()));
  await webhook("workflow_run", { action: "completed", workflow_run: { id: 55, status: "completed", conclusion: "success", actor: { login: "tockodile[bot]" } }, repository: { id: repoId, full_name: "octo/counted" }, installation: { id: 5 } });
  expect(await row()).toMatchObject({ worked: today() });
  expect(await counts("start")).toEqual({ "": 1 });
  expect(await counts("signin")).toEqual({ "": 1 });
});

test("a job still running a week and a month later is noted", async () => {
  await sql((db) => {
    db.exec("INSERT INTO people (user, seen, signed_in, saved) VALUES (?1, ?2, ?2, ?2)", person.id, ago(40));
    db.exec("INSERT INTO savers VALUES (?, ?)", repoId, person.id);
  });
  await statsStub(env).active(repoId, ago(34));
  expect(await row()).toMatchObject({ week: 0, month: 0 });
  await statsStub(env).active(repoId, ago(33));
  expect(await row()).toMatchObject({ week: 1, month: 0 });
  await statsStub(env).active(repoId, ago(10));
  expect(await row()).toMatchObject({ week: 1, month: 1 });
});

test("Global Privacy Control keeps someone out, and deletes what we had", async () => {
  await signIn();
  expect(await row()).toBeDefined();
  const cookie = await signIn({ "sec-gpc": "1" });
  await go("/api/repos", { cookie });
  await save(cookie);
  expect(await row()).toBeUndefined();
  expect(await sql((db) => db.exec("SELECT * FROM savers").toArray())).toEqual([]);
});

test("people on the NOT_COUNTED list aren't followed", async () => {
  person.id = 4343;
  const cookie = await signIn();
  await save(cookie);
  expect(await row()).toBeUndefined();
});

test("taking back access deletes the person, and uninstalling forgets the repository", async () => {
  await save(await signIn());
  const savers = () => sql((db) => db.exec("SELECT * FROM savers").toArray());
  expect(await savers()).toEqual([{ repo: repoId, user: person.id }]);
  await webhook("installation_repositories", { action: "removed", installation: { id: 5, account: { login: "octo", type: "User" } }, repositories_removed: [{ id: repoId }], sender: person });
  expect(await savers()).toEqual([]);
  expect(await row()).toBeDefined();
  await webhook("github_app_authorization", { action: "revoked", sender: person });
  expect(await row()).toBeUndefined();
});

test("the weekly message has the steps, and old records are deleted", async () => {
  await sql((db) => {
    db.exec("INSERT INTO counts VALUES (?1, 'page', '/', 100), (?1, 'page', '/blog', 1200), (?1, 'source', 'google.com', 80), (?1, 'start', '', 20), (?1, 'signin', '', 12), (?2, 'page', '/', 9)", ago(3), ago(400));
    for (let i = 0; i < 10; i++) {
      db.exec("INSERT INTO people (user, seen, signed_in, chose, saved, worked) VALUES (?1, ?2, ?2, ?3, ?4, ?5)", i + 1, ago(3), i < 5 ? ago(3) : null, i < 4 ? ago(3) : null, i < 3 ? ago(3) : null);
    }
    db.exec("INSERT INTO people (user, seen, signed_in, saved, week) VALUES (50, ?1, ?1, ?1, 1), (51, ?1, ?1, ?1, 0), (52, ?2, ?2, ?2, 1)", ago(35), ago(400));
  });
  await runDurableObjectAlarm(statsStub(env));
  expect(discord).toHaveLength(1);
  const { title, fields } = discord[0]!.embeds[0]!;
  expect(title).toMatch(/^🐾 Where people stop, /);
  expect(Object.fromEntries(fields.map((f) => [f.name, f.value.replace(/\\/g, "")]))).toEqual({
    "Page views": "1,300",
    "Selected Continue with GitHub": "20",
    "Finished signing in": "12 of 20 (60%)",
    "New people": "10",
    "Chose a repository": "5 of 10 (50%)",
    "Saved a job": "4 of 5 (80%)",
    "Had a job work": "3 of 4 (75%)",
    "Still running a week later": "1 of 2 (50%)",
    "Still running a month later": "Too early to say",
    "Biggest drop": "8 of 20 stopped before “Finished signing in”",
    "Top pages": "/blog 1200, / 100",
    "Came from": "google.com 80",
  });
  expect(await sql((db) => db.exec("SELECT 1 FROM people WHERE user = 52").toArray())).toEqual([]);
  expect(await sql((db) => db.exec("SELECT 1 FROM counts WHERE day < ?", ago(365)).toArray())).toEqual([]);
  expect(await runInDurableObject(statsStub(env), (_, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now());
});

test("nothing is sent when nobody came, and a counting fault doesn't break a page", async () => {
  await runDurableObjectAlarm(statsStub(env));
  expect(discord).toEqual([]);
  await sql((db) => db.exec("ALTER TABLE counts RENAME TO gone"));
  expect((await go("/", BROWSER)).status).toBe(200);
  await sql((db) => db.exec("ALTER TABLE gone RENAME TO counts"));
});
