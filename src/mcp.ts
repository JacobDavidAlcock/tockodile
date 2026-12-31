/**
 * A small MCP server at POST /mcp: Streamable HTTP with JSON replies and no sessions. It has the same
 * powers as the HTTP API for agents, and never reads the session cookie, so any website may call it.
 *
 * It speaks two generations of the protocol:
 * - 2025-03-26 to 2025-11-25 open with `initialize`. No session ID is given, so each request stands alone.
 * - 2026-07-28 sends the version in each request's `_meta`, and repeats it, the method and the name in headers.
 */
import { bearer, checkSetup, clientIp, type Outcome, propose, putAction, useKey } from "./agent";
import { tellError } from "./ops";
import { MAX_BODY_BYTES, readText } from "./shared";

const MODERN = ["2026-07-28"];
/** Newest first. An `initialize` that asks for an unknown version gets the first. */
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "tockodile", title: "Tockodile", version: "1.1.0" };
const CAPABILITIES = { tools: { listChanged: false } };

/** Claude Code shows an agent only this and the tool names at first, so the problems it solves come first. */
const INSTRUCTIONS = `Use Tockodile when a scheduled GitHub Actions workflow (cron, on: schedule) runs late, gets skipped or fails without anyone noticing, or when someone wants a GitHub Actions workflow to run at a set time. Tockodile is a GitHub App that starts workflows at the minute you set, and messages Slack or Discord if one doesn't start or fails. Without a webhook, it only emails the last person who saved a job, at most once a day.

Don't use it for jobs that aren't GitHub Actions workflows on github.com, for runs less than 5 minutes apart, or if the workflow already starts on time. GitHub can still queue a run after Tockodile starts it, so don't promise exact times.

You do the setup and a person approves it once:
1. Read the files in .github/workflows, then call propose_setup with the repository and its schedules.
2. Send the person message_for_person from the reply. They must open the link, sign in with GitHub, install the App if asked, and approve. You can't do this for them, and must not try: don't open the link yourself.
3. Edit each workflow file: remove the schedule trigger, add workflow_dispatch, and change any condition that checks for the schedule event. Merge it after they approve, and before the first start time. A new workflow file must be merged before they approve.
4. When they say they've approved, call check_setup. It gives you a key, once, for that repository's schedules.
Nothing is scheduled until the person approves, so don't tell them it is.

If you already have a key, use list_schedules, set_schedule and delete_schedule, with no approval needed. The key can't read or change where alerts go. For anything else, call get_docs.`;

const text = (description: string, extra = {}) => ({ type: "string", description, ...extra });
const SCHEDULE = {
  name: text("A short name for the job, used in alerts. Letters, digits, dots, dashes and underscores, but not just . or ..", { pattern: "^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$" }),
  workflow: text("The workflow's file name in .github/workflows, such as nightly-backup.yml."),
  ref: text("The branch or tag to run, usually the default branch, such as main."),
  cron: text("Five parts: minute, hour, day, month, weekday. 0 2 * * * is every day at 02:00. Runs must be at least 5 minutes apart."),
  timezone: text("An IANA timezone, such as Europe/London. GitHub's own schedules use UTC unless the workflow file sets a timezone, so match that when you move one over.", { default: "UTC" }),
};
const SCHEDULE_REQUIRED = ["name", "workflow", "ref", "cron"];
const KEY = text("The key from check_setup, starting tock_. Leave it out if the MCP connection sends it as an Authorization: Bearer header.");
const object = (properties: object, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint = true) => ({
  readOnlyHint, destructiveHint, idempotentHint, openWorldHint,
});

const TOOLS = [
  {
    name: "propose_setup",
    title: "Propose GitHub Actions schedules",
    description:
      "Schedules GitHub Actions workflows (cron) so they start on time, once a person approves. Start here if you don't have a key for the repository. Returns a message to send the person, with an approval link and a code. Nothing is scheduled until they open the link, sign in with GitHub and approve. Before calling, read the workflow files to get the real file names, cron times and timezones. Afterwards, edit those files yourself: remove schedule, add workflow_dispatch, and change any condition that compares github.event_name with 'schedule', because these runs are workflow_dispatch. Tockodile sends no inputs.",
    inputSchema: object(
      {
        repo: text("The repository's full name, such as octocat/hello-world."),
        client: text("Your own name, such as Claude Code. The person sees it on the approval page."),
        schedules: { type: "array", minItems: 1, maxItems: 20, items: object(SCHEDULE, SCHEDULE_REQUIRED) },
        alerts: text("The person's own Slack or Discord incoming webhook URL, if they've given you one. Never invent one. If you leave it out, the approval page asks them for it. Without one, Tockodile only emails the last person who saved a job, at most once a day."),
      },
      ["repo", "client", "schedules"],
    ),
    annotations: hints(false, false, false),
  },
  {
    name: "check_setup",
    title: "Check a proposed setup",
    description:
      "Says whether the person has approved the GitHub Actions schedules you proposed. The first call after they approve returns the key for that repository's schedules, and it's never shown again. Call it when they tell you they've approved, not in a loop.",
    inputSchema: object({ poll_token: text("The poll_token that propose_setup returned, starting tset_.") }, ["poll_token"]),
    annotations: hints(false, false, false),
  },
  {
    name: "list_schedules",
    title: "List schedules and recent runs",
    description: "Lists a repository's GitHub Actions schedules in Tockodile with their next start times, its latest runs with the reason if one didn't start, and whether alerts go to Slack or Discord. Needs a key. Without one, use propose_setup.",
    inputSchema: object({ key: KEY }),
    annotations: hints(true, false, true),
  },
  {
    name: "set_schedule",
    title: "Add or change a schedule",
    description: "Adds a GitHub Actions schedule, or replaces the one with the same name. It takes effect at once, with no approval. The workflow file must have the workflow_dispatch trigger. Needs a key. Without one, use propose_setup.",
    inputSchema: object({ key: KEY, ...SCHEDULE }, SCHEDULE_REQUIRED),
    annotations: hints(false, true, true),
  },
  {
    name: "delete_schedule",
    title: "Delete a schedule",
    description: "Deletes a GitHub Actions schedule and its history, so Tockodile stops starting the job. Ask the person first. If the job should go back to GitHub's own scheduler, put the schedule trigger back in the workflow file. Needs a key.",
    inputSchema: object({ key: KEY, name: SCHEDULE.name }, ["name"]),
    annotations: hints(false, true, true),
  },
  {
    name: "get_docs",
    title: "Read the Tockodile docs",
    description: "Returns the guide for agents: when to use Tockodile and when not to, price, how to check whether a cron schedule really runs late, the whole setup, the workflow file change, the HTTP API, alerts, retries and limits.",
    inputSchema: object({}),
    annotations: hints(true, false, true, false),
  },
];

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID",
  "access-control-max-age": "86400",
};
const CODE = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, header: -32020, version: -32022 };
type Id = string | number | null;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const send = (data: object, status = 200) => Response.json(data, { status, headers: { ...CORS, "cache-control": "no-store" } });
const rpcError = (id: Id, code: number, message: string, status: number, data?: object) =>
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data && { data }) } }, status);

export async function mcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return new Response("This MCP endpoint accepts POST only.", { status: 405, headers: { allow: "POST, OPTIONS", ...CORS } });
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return rpcError(null, CODE.request, "Send JSON-RPC with Content-Type: application/json.", 415);
  }
  const raw = await readText(request);
  if (raw === null) return rpcError(null, CODE.request, `The body can be up to ${MAX_BODY_BYTES / 1024} KB.`, 413);

  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return rpcError(null, CODE.parse, "The body isn't valid JSON.", 400);
  }
  if (Array.isArray(message)) return rpcError(null, CODE.request, "Batches aren't supported. Send one message per request.", 400);
  if (!isObject(message) || message.jsonrpc !== "2.0") return rpcError(null, CODE.request, 'Expected an object with "jsonrpc": "2.0".', 400);
  const { id, method, params = {} } = message;
  if (id !== undefined && typeof id !== "string" && typeof id !== "number") return rpcError(null, CODE.request, "id must be a string or a number.", 400);
  // Notifications, and replies to requests we never send, need no answer.
  if (id === undefined || (method === undefined && ("result" in message || "error" in message))) return new Response(null, { status: 202, headers: CORS });
  if (typeof method !== "string") return rpcError(id, CODE.request, "method must be a string.", 400);
  if (!isObject(params)) return rpcError(id, CODE.params, "params must be an object.", 400);

  try {
    return await dispatch(request, env, id, method, params);
  } catch (e) {
    await tellError(env, "POST /mcp", e);
    return rpcError(id, CODE.internal, "Something went wrong. We've been told about it.", 500);
  }
}

async function dispatch(request: Request, env: Env, id: string | number, method: string, params: Record<string, unknown>): Promise<Response> {
  const header = (name: string) => request.headers.get(name);
  const meta = isObject(params._meta) ? params._meta : {};
  const metaVersion = meta["io.modelcontextprotocol/protocolVersion"];
  const headerVersion = header("mcp-protocol-version");
  const badVersion = (requested: unknown) => rpcError(id, CODE.version, "Unsupported protocol version", 400, { supported: [...MODERN, ...LEGACY], requested });
  const modern = metaVersion !== undefined || (headerVersion !== null && MODERN.includes(headerVersion));

  if (modern) {
    if (metaVersion === undefined) return rpcError(id, CODE.params, 'Missing _meta["io.modelcontextprotocol/protocolVersion"].', 400);
    if (typeof metaVersion !== "string" || !MODERN.includes(metaVersion)) return badVersion(metaVersion);
    if (headerVersion !== metaVersion) return rpcError(id, CODE.header, "MCP-Protocol-Version must match the version in _meta.", 400);
    if (header("mcp-method") !== method) return rpcError(id, CODE.header, "Mcp-Method must match the request's method.", 400);
    if (method === "tools/call" && header("mcp-name") !== params.name) return rpcError(id, CODE.header, "Mcp-Name must match params.name.", 400);
    if (!isObject(meta["io.modelcontextprotocol/clientCapabilities"])) return rpcError(id, CODE.params, 'Missing _meta["io.modelcontextprotocol/clientCapabilities"].', 400);
  } else if (headerVersion !== null && !LEGACY.includes(headerVersion)) return badVersion(headerVersion);

  const done = (result: object, cacheable = false) =>
    send({
      jsonrpc: "2.0",
      id,
      result: modern
        ? { resultType: "complete", ...result, ...(cacheable && { ttlMs: 3_600_000, cacheScope: "public" }), _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } }
        : result,
    });

  if (method === "tools/list") return done({ tools: TOOLS }, true);
  if (method === "tools/call") {
    const args = params.arguments ?? {};
    const tool = TOOLS.find((t) => t.name === params.name);
    if (!tool) return rpcError(id, CODE.params, `Unknown tool. Available: ${TOOLS.map((t) => t.name).join(", ")}.`, 200);
    if (!isObject(args)) return rpcError(id, CODE.params, "arguments must be an object.", 200);
    return done(await callTool(request, env, tool.name, args));
  }
  if (method === "server/discover") {
    return done({ supportedVersions: modern ? MODERN : [...MODERN, ...LEGACY], capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ...(!modern && { serverInfo: SERVER_INFO }) }, true);
  }
  if (!modern && method === "initialize") {
    const protocolVersion = LEGACY.find((v) => v === params.protocolVersion) ?? LEGACY[0];
    return done({ protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
  }
  if (!modern && method === "ping") return done({});
  // Older clients read errors from the body, and expect a 200 with it.
  return rpcError(id, CODE.method, "Method not found", modern ? 404 : 200);
}

async function callTool(request: Request, env: Env, name: string, args: Record<string, unknown>) {
  const ip = clientIp(request);
  const { origin } = new URL(request.url);
  const key = typeof args.key === "string" ? args.key : bearer(request);
  switch (name) {
    case "propose_setup":
      return result(await propose(env, origin, ip, args));
    case "check_setup":
      return result(await checkSetup(env, ip, typeof args.poll_token === "string" ? args.poll_token : ""));
    case "list_schedules":
      return result(await useKey(env, ip, key, () => ({ do: "list" })));
    case "set_schedule":
      return result(await useKey(env, ip, key, () => putAction(args)));
    case "delete_schedule":
      return result(await useKey(env, ip, key, () => (typeof args.name === "string" ? { do: "delete", name: args.name } : "name must be a schedule's name")));
    default: {
      const docs = await env.ASSETS.fetch(new URL("/llms.txt", origin));
      return { content: [{ type: "text", text: await docs.text() }] };
    }
  }
}

const result = ({ status, data }: Outcome) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], ...(status >= 400 && { isError: true }) });
