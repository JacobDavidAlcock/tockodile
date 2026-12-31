import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { agentRoute, clientIp, setupRoute } from "./agent";
import { nextSlots } from "./cron";
import { botLogin, GitHubError, request as github, type RepoRef } from "./github";
import { heard } from "./heard";
import { mailStub, rememberSaver, stopRoute } from "./mail";
import { markdownRoute, pageRoute } from "./markdown";
import { accountLink, opsStub, tell, tellError } from "./ops";
import { secure } from "./security";
import { finishSignIn, readSession, type Session, signOut, startSignIn } from "./session";
import { countJob, countRepository, countVisit, statsStub } from "./stats";
import { body, error, json, parseSchedule, parseTiming, repoStub, type UserRepo, writableRepo } from "./shared";

export { Mail } from "./mail";
export { Ops } from "./ops";
export { Repo } from "./repo";
export { Setup } from "./setup";
export { Stats } from "./stats";

/** Runs of each job that the page gets at a time. */
const RUNS_PAGE = 10;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
/** The biggest webhook GitHub sends. */
const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

/** Pages in public/ are served before this runs, and don't count as Worker requests, except those in run_worker_first. Those are the public pages, so that visits can be counted. */
export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return secure(await route(request, env, ctx));
    } catch (e) {
      const where = new URL(request.url).pathname.split("/").slice(0, 3).join("/").replace(/^\/setup\/.*/, "/setup");
      ctx.waitUntil(tellError(env, `${request.method} ${where}`, e));
      return secure(await failure(request, env));
    }
  },
} satisfies ExportedHandler<Env>;

/** People get a page, and code gets JSON. */
async function failure(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET" && request.headers.get("accept")?.includes("text/html")) {
    const page = await env.ASSETS.fetch(new URL("/500", request.url)).catch(() => null);
    if (page?.ok) return new Response(page.body, { status: 500, headers: { ...Object.fromEntries(page.headers), "cache-control": "no-store" } });
  }
  return error(500, "Something went wrong. We've been told about it");
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname, origin } = new URL(request.url);
  const target = `${request.method} ${pathname}`;
  if (target === "POST /github/webhook") return webhook(request, env, ctx);
  if (target === "POST /github/marketplace") return marketplace(request, env, ctx);
  if (pathname === "/healthz" && ["GET", "HEAD"].includes(request.method)) return health(request, env);
  if (target === "GET /login") return startSignIn(request, env);
  if (target === "GET /auth/callback") return finishSignIn(request, env);
  // Every "Continue with GitHub" button. New and returning people both end up at /app.
  if (target === "GET /start") return (await readSession(request, env)) ? goTo("/app") : startSignIn(request, env);
  // Choosing repositories on GitHub. People sign in first, so that they come back to a page that knows them.
  if (target === "GET /install") {
    return (await readSession(request, env)) ? goTo(`https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new`) : startSignIn(request, env, "/install");
  }

  const page = (await markdownRoute(request, env, pathname)) ?? (await pageRoute(request, env, pathname));
  if (page) {
    if (page.ok || page.status === 304) countVisit(request, env, pathname);
    return page;
  }

  // Agents use tokens, not the session cookie, so these come before the check on where a change came from.
  const agent = await agentRoute(request, env, pathname);
  if (agent) return agent;

  // Mail apps post here themselves, so this also comes before that check.
  const stopped = await stopRoute(request, env, pathname);
  if (stopped) return stopped;

  // The session cookie is sent automatically, so make sure our own page made the change.
  if (request.method !== "GET" && request.headers.get("origin") !== origin) return error(403, "Wrong origin");
  if (target === "POST /logout") return signOut(request, env);
  if (!pathname.startsWith("/api/")) return notFoundPage(env, origin);

  const session = await readSession(request, env);
  if (!session) return error(401, "Sign in first");
  if (!(await env.USER_LIMIT.limit({ key: String(session.id ?? session.login) })).success) return error(429, "Too many requests. Try again in a minute");
  try {
    return await api(request, env, pathname, session);
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (e.status === 401) return error(401, "Sign in again");
    return error(502, `${e.message}. Try again in a minute`);
  }
}

/** For an uptime monitor. It checks the settings and that a Durable Object answers, because without those no job starts. */
async function health(request: Request, env: Env): Promise<Response> {
  if (!(await env.AGENT_LIMIT.limit({ key: `health:${clientIp(request)}` })).success) return error(429, "Too many requests. Try again in a minute");
  const ready = [env.GITHUB_PRIVATE_KEY, env.GITHUB_WEBHOOK_SECRET, env.GITHUB_CLIENT_SECRET, env.SESSION_SECRET].every(Boolean);
  const ok = ready && (await opsStub(env).ping().catch(() => false));
  return Response.json({ ok }, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
}

/** These redirects depend on who's signed in, so nothing may keep a copy. */
const goTo = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });

async function api(request: Request, env: Env, path: string, session: Session): Promise<Response> {
  if (path === "/api/repos" && request.method === "GET") {
    const found = await listRepos(session.token);
    if (found.repos.length && session.id) countRepository(env, session.id);
    return json({ login: session.login, ...found });
  }

  // Shows when a schedule would start, before it's saved.
  if (path === "/api/preview" && request.method === "GET") {
    const query = new URL(request.url).searchParams;
    const timing = parseTiming(query.get("cron"), query.get("timezone"));
    if (typeof timing === "string") return error(400, timing);
    return json({ next: nextSlots(timing.cron, timing.timezone, Date.now(), 3).map((t) => new Date(t).toISOString()) });
  }

  const setup = await setupRoute(request, env, path, session);
  if (setup) return setup;

  const match = path.match(/^\/api\/repos\/([\w.-]+\/[\w.-]+)(?:\/(alerts|heard)|\/schedules\/([\w.-]{1,100})(\/runs?)?)?$/);
  if (!match) return error(404, "Not found");
  const found = await writableRepo(session.token, match[1]!);
  if (!found) return error(404, "Can't find that repository, or you don't have write access to it");
  const repo: RepoRef = { id: found.id, name: found.full_name };
  const stub = repoStub(env, repo.id);
  const name = match[3];

  if (match[2] === "heard") {
    if (request.method !== "POST") return error(405, "Use POST");
    return heard(env, stub, repo, await body(request));
  }
  if (match[2]) {
    if (request.method !== "PUT") return error(405, "Use PUT");
    const { url } = await body(request);
    if (typeof url !== "string") return error(400, "url must be a webhook URL");
    const result = await stub.putAlerts(repo, url.trim());
    return "error" in result ? error(422, result.error) : json(result);
  }
  if (!name) {
    if (request.method !== "GET") return error(405, "Use GET");
    const [state, keys, asked, workflows] = await Promise.all([stub.list(RUNS_PAGE), stub.keys(), stub.wasAsked(), listWorkflows(session.token, repo.name)]);
    return json({ name: repo.name, branch: found.default_branch, workflows, keys, asked, ...state });
  }
  if (match[4] === "/runs") {
    if (request.method !== "GET") return error(405, "Use GET");
    const before = Date.parse(new URL(request.url).searchParams.get("before") ?? "");
    if (Number.isNaN(before)) return error(400, "before must be a date and time");
    return json({ runs: await stub.runsBefore(name, before, RUNS_PAGE) });
  }
  if (match[4]) {
    if (request.method !== "POST") return error(405, "Use POST");
    const result = await stub.runNow(repo, name);
    return "error" in result ? error(422, result.error) : json(result);
  }
  if (request.method === "DELETE") {
    return (await stub.deleteSchedule(name)) ? new Response(null, { status: 204 }) : error(404, `No schedule called ${name}`);
  }
  if (request.method !== "PUT") return error(405, "Use PUT or DELETE");
  const input = parseSchedule(await body(request));
  if (typeof input === "string") return error(400, input);
  const result = await stub.putSchedule(repo, name, input);
  if (!("error" in result)) {
    rememberSaver(env, session, repo.id, async () => stub.hasAlerts());
    if (session.id) countJob(env, session.id, repo.id);
  }
  return "error" in result ? error(422, result.error) : json({ name, ...input, ...result });
}

/** Lists the repositories where the App is installed and this person can write, and says whether it's installed anywhere they can see. */
async function listRepos(token: string): Promise<{ installed: boolean; repos: string[]; more: boolean }> {
  const { items: installations } = await allPages<{ id: number }>(token, "/user/installations", "installations");
  const repos = await Promise.all(
    installations.map((i) => allPages<UserRepo>(token, `/user/installations/${i.id}/repositories`, "repositories")),
  );
  return {
    installed: installations.length > 0,
    /** Whether some were left out, because there are too many to list. */
    more: repos.some((r) => r.more),
    repos: repos
      .flatMap((r) => r.items)
      .filter((r) => r.permissions?.push && !r.archived)
      .map((r) => r.full_name)
      .sort((a, b) => a.localeCompare(b)),
  };
}

/** Gets every page of a list from GitHub, up to `max`. The first says how many there are, so the rest load together. */
async function allPages<T>(token: string, path: string, key: string, max = MAX_PAGES): Promise<{ items: T[]; more: boolean }> {
  const get = async (page: number) => {
    const res = await github<Record<string, T[]> & { total_count?: number }>("GET", `${path}?per_page=${PAGE_SIZE}&page=${page}`, token);
    return { items: res[key] as T[], total: res.total_count ?? 0 };
  };
  const first = await get(1);
  const pages = Math.ceil(first.total / PAGE_SIZE);
  const rest = await Promise.all(Array.from({ length: Math.max(0, Math.min(pages, max) - 1) }, (_, i) => get(i + 2)));
  return { items: [first, ...rest].flatMap((p) => p.items), more: pages > max };
}

/** Lists workflow file names. The list only helps to fill in the form, so a failure gives an empty one. */
async function listWorkflows(token: string, repo: string): Promise<string[]> {
  try {
    const { items } = await allPages<{ path: string }>(token, `/repos/${repo}/actions/workflows`, "workflows", 5);
    return items.map((w) => w.path).filter((p) => p.startsWith(".github/workflows/")).map((p) => p.slice(18)).sort();
  } catch {
    return [];
  }
}

/** The text of a webhook that GitHub signed with this secret, or the reply to send if it didn't. */
async function signedBody(request: Request, secret: string | undefined): Promise<string | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_WEBHOOK_BYTES) return error(413, "Too big");
  const text = await request.text();
  const expected = secret && `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;
  return expected && same(request.headers.get("x-hub-signature-256") ?? "", expected) ? text : error(401, "Bad signature");
}

const PLAN_CHANGES: Record<string, string> = {
  purchased: "New GitHub Marketplace order",
  changed: "GitHub Marketplace plan changed",
  pending_change: "GitHub Marketplace plan will change",
  pending_change_cancelled: "GitHub Marketplace plan change called off",
  cancelled: "GitHub Marketplace plan cancelled",
};

/**
 * Plan changes from our GitHub Marketplace listing, which has its own webhook and secret. Everything is free, so there's
 * nothing to turn on or off: we only tell ourselves. Installing and uninstalling arrive at the App's own webhook.
 */
async function marketplace(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const text = await signedBody(request, env.MARKETPLACE_WEBHOOK_SECRET);
  if (typeof text !== "string") return text;
  const event = JSON.parse(text) as {
    action: string;
    marketplace_purchase?: { account?: { login?: string; type?: string }; plan?: { name?: string } };
  };
  const title = Object.hasOwn(PLAN_CHANGES, event.action) && PLAN_CHANGES[event.action];
  if (request.headers.get("x-github-event") === "marketplace_purchase" && title) {
    const { account: { login, type } = {}, plan } = event.marketplace_purchase ?? {};
    ctx.waitUntil(tell(env, {
      kind: "marketplace",
      title,
      fields: { Account: login ?? "Unknown", Type: accountType(type), Plan: plan?.name ?? "Unknown" },
      ...(login && { link: accountLink(login) }),
    }));
  }
  return new Response(null, { status: 204 });
}

const accountType = (type?: string) => (type === "User" ? "Person" : type === "Organization" ? "Organisation" : "Unknown");

/**
 * Receives every workflow event from every installed repository, so it drops
 * the ones we didn't cause here, before they cost a Durable Object request.
 */
async function webhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const text = await signedBody(request, env.GITHUB_WEBHOOK_SECRET);
  if (typeof text !== "string") return text;
  const kind = request.headers.get("x-github-event");
  const event = JSON.parse(text) as {
    action: string;
    workflow_run: { id: number; conclusion: string | null; actor: { login: string } | null };
    repository: { id: number; full_name: string };
    sender?: { id: number };
    installation?: { account?: { login?: string; type?: string } };
    repositories?: { id: number }[];
    repositories_removed?: { id: number }[];
  };
  if (kind === "workflow_run" && event.action === "completed" && event.workflow_run.actor?.login === botLogin(env)) {
    await repoStub(env, event.repository.id).runCompleted(event.workflow_run.id, event.workflow_run.conclusion, event.repository.full_name);
  }
  if (kind === "installation" && (event.action === "created" || event.action === "deleted")) {
    const { login, type } = event.installation?.account ?? {};
    ctx.waitUntil(tell(env, {
      ...(event.action === "created"
        ? { kind: "installed", title: "New sign-up" }
        : { kind: "uninstalled", title: "Someone uninstalled Tockodile" }),
      fields: {
        Account: login ?? "Unknown",
        Type: accountType(type),
        Repositories: event.repositories?.length ?? 0,
      },
      ...(login && { link: accountLink(login) }),
    }));
  }
  const removed =
    kind === "installation" && event.action === "deleted" ? event.repositories
    : kind === "installation_repositories" && event.action === "removed" ? event.repositories_removed
    : [];
  const ids = (removed ?? []).map((r) => r.id);
  await Promise.all([...ids.map((id) => repoStub(env, id).clear()), ids.length && mailStub(env).forgetRepos(ids), ids.length && statsStub(env).forgetRepos(ids)]);
  // Someone took back the App's access to their GitHub account. GitHub sends this to every App.
  if (kind === "github_app_authorization" && event.action === "revoked" && event.sender) {
    await Promise.all([mailStub(env).forgetPerson(event.sender.id), statsStub(env).forgetPerson(event.sender.id)]);
  }
  return new Response(null, { status: 204 });
}

function same(a: string, b: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

async function notFoundPage(env: Env, origin: string): Promise<Response> {
  const page = await env.ASSETS.fetch(new URL("/404", origin));
  return new Response(page.body, { status: 404, headers: page.headers });
}
