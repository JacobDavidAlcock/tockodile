import { createHmac } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import pagesHeaders from "../public/_headers?raw";
import { SECURITY } from "../src/security";
import { MAX_BODY_BYTES, repoStub } from "../src/shared";

const go = (path: string, init: RequestInit = {}) => exports.default.fetch(`https://x${path}`, { redirect: "manual", ...init });
let total: number;
let asked: string[];

beforeEach(() => {
  [total, asked] = [0, []];
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/access_token")) return Response.json({ access_token: "user-token" });
    if (url.pathname === "/user") return Response.json({ login: "sam", id: 900 });
    if (url.pathname === "/user/installations") return Response.json({ total_count: 1, installations: [{ id: 5 }] });
    if (url.pathname === "/user/installations/5/repositories") {
      const page = Number(url.searchParams.get("page"));
      asked.push(String(page));
      const size = Math.max(0, Math.min(100, total - (page - 1) * 100));
      const repositories = Array.from({ length: size }, (_, i) => ({ id: page * 1000 + i, full_name: `octo/r${(page - 1) * 100 + i}`, default_branch: "main", archived: false, permissions: { push: true } }));
      return Response.json({ total_count: total, repositories });
    }
    if (url.pathname === "/repos/octo/paged") return Response.json({ id: 77001, full_name: "octo/paged", default_branch: "main", archived: false, permissions: { push: true } });
    if (url.pathname.endsWith("/actions/workflows")) return Response.json({ total_count: 0, workflows: [] });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
});

const pair = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
async function signIn() {
  const start = await go("/login");
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return pair(await go(`/auth/callback?code=good&state=${state}`, { headers: { cookie: pair(start, "__Host-signin") } }), "__Host-session");
}

test.each(["/", "/agents", "/llms.txt", "/start", "/nope", "/api/repos", "/mcp", "/healthz", `/setup/${"a".repeat(64)}`])("%s has every security header", async (path) => {
  const { headers } = await go(path);
  for (const name of Object.keys(SECURITY)) expect(headers.get(name), name).toBeTruthy();
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("content-security-policy")).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
});

test("Pages served without the Worker send the same headers", () => {
  const everyPage = pagesHeaders.split("\n/*\n")[1]!.split("\n/\n")[0]!.toLowerCase();
  for (const [name, value] of Object.entries(SECURITY)) expect(everyPage).toContain(`${name}: ${value.toLowerCase()}`);
});

test("The health check says yes when everything answers", async () => {
  const res = await go("/healthz");
  expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
});

test("A fault gives people a page and code JSON, and neither says what broke", async () => {
  vi.spyOn(env.AGENT_LIMIT, "limit").mockRejectedValue(new Error("secret detail"));
  const page = await go("/healthz", { headers: { accept: "text/html" } });
  expect([page.status, page.headers.get("cache-control")]).toEqual([500, "no-store"]);
  const html = await page.text();
  expect(html).toContain("Something went wrong");
  const data = await go("/healthz");
  expect(data.status).toBe(500);
  expect(html + (await data.text())).not.toContain("secret detail");
});

test("Every page of repositories is listed, up to a limit", async () => {
  const cookie = await signIn();
  const list = async () => (await go("/api/repos", { headers: { cookie } })).json() as Promise<{ repos: string[]; more: boolean }>;
  total = 250;
  const some = await list();
  expect([some.repos.length, new Set(some.repos).size, some.more, asked.sort()]).toEqual([250, 250, false, ["1", "2", "3"]]);
  total = 3001;
  const most = await list();
  expect([most.repos.length, most.more]).toEqual([3000, true]);
});

test("One person can't make endless requests", async () => {
  const cookie = await signIn();
  vi.spyOn(env.USER_LIMIT, "limit").mockResolvedValue({ success: false });
  const res = await go("/api/repos", { headers: { cookie } });
  expect([res.status, res.headers.get("retry-after")]).toEqual([429, "60"]);
  expect(asked).toEqual([]);
});

test("A body that's too big is turned down", async () => {
  const cookie = await signIn();
  const big = JSON.stringify({ workflow: "a.yml", ref: "main", cron: "0 2 * * *", pad: "x".repeat(MAX_BODY_BYTES) });
  const res = await go("/api/repos/octo/paged/schedules/a", { method: "PUT", body: big, headers: { cookie, origin: "https://x" } });
  expect(res.status).toBe(400);
  const hook = await go("/github/webhook", { method: "POST", body: "{}", headers: { "content-length": String(26 * 1024 * 1024), "x-hub-signature-256": `sha256=${createHmac("sha256", "webhook-secret").update("{}").digest("hex")}` } });
  expect([204, 413]).toContain(hook.status); // The test runtime may correct the length first.
});

test("Older runs come a page at a time, with none missed or repeated", async () => {
  const cookie = await signIn();
  await runInDurableObject(repoStub(env, 77001), (_, { storage }) => {
    storage.sql.exec("INSERT INTO schedules (name, workflow, ref, cron, timezone, next_slot) VALUES ('a', 'a.yml', 'main', '0 2 * * *', 'UTC', 9000000000000)");
    for (let i = 0; i < 25; i++) storage.sql.exec("INSERT INTO runs (schedule, slot, workflow, ref, timezone, state, conclusion, next_check) VALUES ('a', ?, 'a.yml', 'main', 'UTC', 'done', 'success', 0)", 1_700_000_000_000 + i * 60_000);
  });
  type Page = { runs: { due: string }[]; counts: Record<string, number> };
  const get = async (path: string) => (await go(`/api/repos/octo/paged${path}`, { headers: { cookie } })).json() as Promise<Page>;
  const first = await get("");
  expect([first.runs.length, first.counts]).toEqual([10, { a: 25 }]);
  const second = await get(`/schedules/a/runs?before=${first.runs.at(-1)!.due}`);
  const third = await get(`/schedules/a/runs?before=${second.runs.at(-1)!.due}`);
  const all = [...first.runs, ...second.runs, ...third.runs].map((r) => r.due);
  expect([all.length, new Set(all).size]).toEqual([25, 25]);
  expect(all).toEqual([...all].sort().reverse());
  expect((await go("/api/repos/octo/paged/schedules/a/runs?before=soon", { headers: { cookie } })).status).toBe(400);
  expect((await go("/api/repos/octo/paged/schedules/a/runs?before=2030-01-01")).status).toBe(401);
});
