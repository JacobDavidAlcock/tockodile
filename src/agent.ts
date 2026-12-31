import { randomBytes, randomInt } from "node:crypto";
import { alertService } from "./alerts";
import { nextSlot } from "./cron";
import { isInstalled, type RepoRef } from "./github";
import { hash, keyRepo } from "./keys";
import { rememberSaver } from "./mail";
import { mcp } from "./mcp";
import type { AgentAction } from "./repo";
import type { Session } from "./session";
import { countJob } from "./stats";
import type { NamedSchedule, Proposal, ScheduleResult } from "./setup";
import { body, error, json, MAX_BODY_BYTES, parseSchedule, readText, repoStub, writableRepo } from "./shared";

const MAX_SCHEDULES = 20;
/** Not . or .., because browsers drop those from addresses, so the page couldn't change or delete the job. */
const NAME = /^(?!\.{1,2}$)[\w.-]{1,100}$/;
/** Letters and digits that can't be mistaken for each other. */
const CODE_LETTERS = "ACDEFGHJKMNPQRTVWXY34679";
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** The outcome of something an agent asked for: an HTTP status and a body. */
export type Outcome = { status: number; data: object };
const fail = (status: number, message: string): Outcome => ({ status, data: { error: message } });
const reply = ({ status, data }: Outcome) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// ── For agents: tokens and keys, never the session cookie ──

/** Answers the routes that agents use, or returns null if this isn't one. */
export async function agentRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const { method } = request;
  if (path === "/mcp") return mcp(request, env);

  const page = path.match(/^\/setup\/([0-9a-f]{64})$/);
  if (page && method === "GET") return setupPage(request, env);

  if (path === "/api/setups") {
    if (method !== "POST") return error(405, "Use POST");
    const input = await readJson(request);
    return input instanceof Response ? input : reply(await propose(env, new URL(request.url).origin, clientIp(request), input));
  }
  if (path === "/api/setups/status") {
    if (method !== "GET") return error(405, "Use GET");
    return reply(await checkSetup(env, clientIp(request), bearer(request)));
  }

  const match = path.match(/^\/api\/schedules(?:\/([^/]+))?$/);
  if (!match) return null;
  const name = match[1];
  let action: () => AgentAction | string;
  if (!name && method === "GET") action = () => ({ do: "list" });
  else if (name && method === "DELETE") action = () => ({ do: "delete", name });
  else if (name && method === "PUT") {
    const input = await readJson(request);
    if (input instanceof Response) return input;
    action = () => putAction({ ...input, name });
  } else return error(405, name ? "Use PUT or DELETE" : "Use GET");
  return reply(await useKey(env, clientIp(request), bearer(request), action));
}

export const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";

/** Checks and stores a proposal. Nothing happens to the repository until a person approves it. */
export async function propose(env: Env, origin: string, ip: string, input: Record<string, unknown>): Promise<Outcome> {
  // Limited first, because checking 20 cron expressions costs more than anything else here.
  if (!(await env.SETUP_LIMIT.limit({ key: ip })).success) return fail(429, "Too many setups from this address. Try again in a minute");
  const proposal = parseProposal(input);
  if (typeof proposal === "string") return fail(400, proposal);

  const id = env.SETUP.newUniqueId();
  const secret = randomBytes(32).toString("hex");
  const letters = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
  const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
  const expires = await env.SETUP.get(id).create(proposal, code, hash(secret));
  const url = `${origin}/setup/${id}`;
  const files = [...new Set(proposal.schedules.map((s) => `.github/workflows/${s.workflow}`))].join(", ");
  return {
    status: 201,
    data: {
      message_for_person: messageForPerson(proposal, origin, url, code),
      approval_url: url,
      code,
      poll_token: `tset_${id}_${secret}`,
      expires,
      next_steps: [
        "Send the person message_for_person. You can change the wording, but keep the link, the code, the part about your key, and the fact that nothing is scheduled yet. Don't open the link yourself.",
        `In ${files}, remove the schedule trigger and add workflow_dispatch under on. Without workflow_dispatch, Tockodile can't start the workflow. If schedule stays in, the job can run twice. The change must reach the default branch, and any other branch named in ref. Change any condition that checks github.event_name for schedule: these runs are workflow_dispatch. Merge changes to existing files after the person approves and before the first start time, but merge a new workflow file before they approve, or its schedule isn't saved.`,
        "Nothing is scheduled until they approve. When they say they have, check the setup with poll_token. The first check after approval returns a key for this repository's schedules, once only. Keep it secret and out of the repository.",
      ],
    },
  };
}

/** What the agent tells its person. It says what they'd be agreeing to, because the agent may not. */
function messageForPerson({ repo, schedules, alerts }: Proposal, origin: string, url: string, code: string): string {
  const what = schedules.length === 1 ? "a schedule" : `${schedules.length} schedules`;
  return `I've proposed ${what} for ${repo} with Tockodile, a GitHub App that starts GitHub Actions workflows at set times. Nothing is scheduled until you approve.

1. Open ${url}
2. Sign in with GitHub, and check that the page shows this code: ${code}
3. Check the schedules, then approve or reject them.

The page may ask you to install the App on the repository.${alerts ? "" : " If the repository has no Slack or Discord webhook for alerts yet, you can add one there, or later."}

If you approve, I also get a key that can add, change and delete this repository's schedules without asking you again. You can revoke it at ${origin}/app.

The link works for 24 hours. Tell me when you've decided.`;
}

/** Reports on a proposal to the agent that made it. */
export async function checkSetup(env: Env, ip: string, token: string): Promise<Outcome> {
  if (!(await env.AGENT_LIMIT.limit({ key: ip })).success) return fail(429, "Too many requests. Try again in a minute");
  const match = token.match(/^tset_([0-9a-f]{64})_([0-9a-f]{64})$/);
  const setup = match && (await setupStub(env, match[1]!)?.poll(hash(match[2]!)));
  if (!setup) return fail(404, "There's no setup for that poll token. Setups are deleted after 24 hours. Propose it again");
  const { state, repo, results, grant } = setup;
  if (state === "pending") return { status: 200, data: { status: "pending", message: "The person hasn't approved this yet. Check again when they say they have" } };
  if (state === "rejected") return { status: 200, data: { status: "rejected", message: "The person turned this down. Ask them what they'd like instead" } };
  const key = grant && (await repoStub(env, grant.repoId).collectKey(grant.keyId));
  const saved = results.some((r) => r.error) ? "Some schedules weren't saved: see error on each. Fix the cause, then set them again with the key." : "Every schedule is saved.";
  const aboutKey = key
    ? "This is the only time the key is shown. It can list, set and delete schedules on this repository. Keep it secret and out of the repository."
    : "There's no key in this reply, because it was already collected or has been revoked. If you need one, propose a new setup. The person can revoke old keys at /app.";
  return { status: 200, data: { status: "approved", repo, schedules: results, ...(key && { key }), message: `${saved} ${aboutKey}` } };
}

/** Does something to a repository's schedules with an agent key. `action` returns a message if the request is wrong. */
export async function useKey(env: Env, ip: string, key: string, action: () => AgentAction | string): Promise<Outcome> {
  if (!(await env.AGENT_LIMIT.limit({ key: ip })).success) return fail(429, "Too many requests. Try again in a minute");
  if (!key) return fail(401, "This needs a key for the repository. If you don't have one, propose a setup, and a person can approve it");
  const badKey = fail(401, "That key doesn't work. It may have been revoked, the App uninstalled, or the person who approved it may have lost write access. Propose a new setup to get another");
  const repoId = keyRepo(env, key);
  if (!repoId) return badKey;
  const wanted = action();
  if (typeof wanted === "string") return fail(400, wanted);
  const result = await repoStub(env, repoId).withKey(hash(key), wanted);
  if (!result) return badKey;
  if ("unavailable" in result && result.unavailable) return fail(503, result.unavailable);
  if ("error" in result) return fail(422, result.error);
  if ("deleted" in result && !result.deleted) return fail(404, "There's no schedule with that name");
  return { status: 200, data: result };
}

// ── For the person approving ──

/** Answers the signed-in routes for setups and agent keys, or returns null if this isn't one. */
export async function setupRoute(request: Request, env: Env, path: string, session: Session): Promise<Response | null> {
  const { method } = request;
  const key = path.match(/^\/api\/repos\/([\w.-]+\/[\w.-]+)\/keys\/([0-9a-f]{12})$/);
  if (key) {
    if (method !== "DELETE") return error(405, "Use DELETE");
    const found = await writableRepo(session.token, key[1]!);
    if (!found) return error(404, "Can't find that repository, or you don't have write access to it");
    return (await repoStub(env, found.id).revokeKey(key[2]!)) ? new Response(null, { status: 204 }) : error(404, "That key is already gone");
  }

  const match = path.match(/^\/api\/setups\/([0-9a-f]{64})(?:\/(approve|reject))?$/);
  if (!match) return null;
  const action = match[2];
  if (method !== (action ? "POST" : "GET")) return error(405, action ? "Use POST" : "Use GET");
  const stub = setupStub(env, match[1]!);
  const setup = await stub?.view();
  if (!stub || !setup) return error(404, "This link has expired, or it was never valid. Ask your agent for a new one");
  if (action === "reject") return (await stub.reject()) ? json({ state: "rejected" }) : error(409, "This has already been decided");

  const found = await writableRepo(session.token, setup.repo);
  if (!action) {
    const summary = { login: session.login, repo: setup.repo, client: setup.client, code: setup.code, state: setup.state };
    // Without access, say nothing more about the repository. It may be a private one that isn't theirs.
    if (!found) return json({ ...summary, access: false });
    if (setup.state !== "pending") return json({ ...summary, access: true, results: setup.results });
    const [installed, now] = await Promise.all([isInstalled(env, found.full_name), repoStub(env, found.id).list()]);
    return json({
      ...summary,
      access: true,
      installed,
      alertsNow: now.alerts,
      alertsProposed: setup.alerts && { service: alertService(setup.alerts), ending: setup.alerts.slice(-4) },
      schedules: setup.schedules.map((s) => ({
        ...s,
        next: new Date(nextSlot(s.cron, s.timezone, Date.now())).toISOString(),
        replaces: now.schedules.some((n) => n.name === s.name),
      })),
    });
  }

  if (!found) return error(404, "You need write access to this repository, and the App installed on it");
  if (!(await isInstalled(env, found.full_name))) return error(409, "Install the App on this repository first");
  const { url } = await body(request);
  if (!(await stub.claim())) return error(409, "This has expired, been decided already, or is being approved now. Reload the page");
  try {
    const typed = typeof url === "string" ? url.trim() : "";
    const outcome = await approve(env, { id: found.id, name: found.full_name }, setup, typed, session);
    if ("error" in outcome) {
      await stub.release();
      return error(422, outcome.error);
    }
    await stub.approve({ repoId: found.id, keyId: outcome.keyId }, outcome.results);
    const repo = repoStub(env, found.id);
    if (outcome.results.some((r) => !("error" in r))) {
      rememberSaver(env, session, found.id, async () => repo.hasAlerts());
      if (session.id) countJob(env, session.id, found.id);
    }
    return json({ state: "approved", results: outcome.results, asked: await repo.wasAsked() });
  } catch (e) {
    await stub.release();
    throw e;
  }
}

/**
 * Applies a proposal. It stops before changing any schedule if alerts can't be set up. After that, a
 * schedule that fails doesn't stop the others, and the agent can fix it with its key.
 */
async function approve(
  env: Env, repo: RepoRef, setup: Proposal, typed: string, person: Session,
): Promise<{ error: string } | { keyId: string; results: ScheduleResult[] }> {
  const stub = repoStub(env, repo.id);
  // An agent's webhook never replaces one that a person has already chosen.
  const url = typed || ((await stub.list()).alerts ? null : setup.alerts);
  if (url) {
    const saved = await stub.putAlerts(repo, url);
    if ("error" in saved) return saved;
  }
  const reserved = await stub.reserveKey(repo, setup.client, person.login, person.id);
  if ("error" in reserved) return reserved;
  try {
    // Announced as one approval, not up to 20 new schedules, which would crowd out other events.
    const results = await Promise.all(
      setup.schedules.map(async ({ name, ...input }): Promise<ScheduleResult> => ({ name, ...(await stub.putSchedule(repo, name, input, false)) })),
    );
    return { keyId: reserved.id, results };
  } catch (e) {
    await stub.revokeKey(reserved.id);
    throw e;
  }
}

async function setupPage(request: Request, env: Env): Promise<Response> {
  const page = await env.ASSETS.fetch(new URL("/setup", request.url));
  const headers = new Headers(page.headers);
  // The address holds the setup's ID, so don't pass it to other sites or keep a copy.
  headers.set("referrer-policy", "no-referrer");
  headers.set("cache-control", "no-store");
  headers.set("content-security-policy", PAGE_CSP);
  return new Response(page.body, { status: page.status, headers });
}

/** Finds a setup's object. Made-up IDs fail Cloudflare's own check, so they never create one. */
function setupStub(env: Env, id: string) {
  try {
    return env.SETUP.get(env.SETUP.idFromString(id));
  } catch {
    return null;
  }
}

// ── Checking what agents send ──

function parseProposal(input: Record<string, unknown>): Proposal | string {
  const { repo, client, schedules, alerts = null } = input;
  if (typeof repo !== "string" || !/^[\w-]{1,100}\/(?!\.\.?$)[\w.-]{1,100}$/.test(repo)) return "repo must be a full name, such as octocat/hello-world";
  // Shown on the approval page, so nothing that could pass for part of the page's own wording.
  const name = typeof client === "string" ? client.replace(/[^\w .-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
  if (!name) return "client must be your name, such as Claude Code";
  if (alerts !== null && (typeof alerts !== "string" || alerts.length > 500 || !alertService(alerts))) {
    return "alerts must be a Slack or Discord incoming webhook URL. Leave it out if you don't have one, and the person can add it";
  }
  if (!Array.isArray(schedules) || !schedules.length || schedules.length > MAX_SCHEDULES) return `schedules must be a list of 1 to ${MAX_SCHEDULES} schedules`;
  const parsed: NamedSchedule[] = [];
  for (const item of schedules) {
    const schedule = parseNamed(item && typeof item === "object" ? (item as Record<string, unknown>) : {});
    if (typeof schedule === "string") return schedule;
    if (parsed.some((p) => p.name === schedule.name)) return `Two schedules are called ${schedule.name}`;
    parsed.push(schedule);
  }
  return { repo, client: name, schedules: parsed, alerts };
}

/** Applies the same rules as the schedules page. Returns a message if something's wrong. */
function parseNamed(input: Record<string, unknown>): NamedSchedule | string {
  const { name } = input;
  if (typeof name !== "string" || !NAME.test(name)) return "name must be 1 to 100 letters, digits, dots, dashes or underscores, and not just . or ..";
  const parsed = parseSchedule(input);
  return typeof parsed === "string" ? `${name}: ${parsed}` : { name, ...parsed };
}

export function putAction(input: Record<string, unknown>): AgentAction | string {
  const parsed = parseNamed(input);
  if (typeof parsed === "string") return parsed;
  const { name, ...schedule } = parsed;
  return { do: "put", name, input: schedule };
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await readText(request);
  if (text === null) return error(413, `The body can be up to ${MAX_BODY_BYTES / 1024} KB`);
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Same answer as for JSON that isn't an object.
  }
  return error(400, "The body must be a JSON object");
}

/** The address to count requests against. A home connection has a whole IPv6 /64, so those count as one. */
export function clientIp(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array<string>(zeros).fill("0"), ...end].slice(0, 4).join(":");
}
