import { nextSlot, NoMatch, shortestGap } from "./cron";
import { GitHubError, request as github } from "./github";
import type { ScheduleInput } from "./repo";

export const MIN_GAP_MINUTES = 5;
export const MAX_BODY_BYTES = 32 * 1024;
/** What Git allows in a branch or tag name, minus invisible characters that could disguise one. */
const REF = /^[^\s\p{C}~^:?*[\\]{1,250}$/u;

export interface UserRepo {
  id: number;
  full_name: string;
  default_branch: string;
  archived: boolean;
  permissions?: { push: boolean };
}

/** Asks GitHub every time, so losing access to a repository takes effect at once. */
export async function writableRepo(token: string, name: string): Promise<UserRepo | null> {
  try {
    const repo = await github<UserRepo>("GET", `/repos/${name}`, token);
    return repo.permissions?.push ? repo : null;
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  }
}

export function repoStub(env: Env, id: number) {
  // GitHub's API is served from the eastern US, so keep the objects that call it nearby.
  return env.REPO.get(env.REPO.idFromName(String(id)), { locationHint: "enam" });
}

/** Reads a body of up to MAX_BODY_BYTES. Returns null, without reading the rest, if it's bigger. */
export async function readText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a JSON body. One that's too big or isn't JSON counts as empty, so the usual checks turn it down. */
export async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return (JSON.parse((await readText(request)) ?? "{}") as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

/** Returns the schedule, or a message saying what's wrong with it. */
export function parseSchedule({ workflow, ref, cron, timezone = "UTC" }: Record<string, unknown>): ScheduleInput | string {
  if (typeof workflow !== "string" || !/^[\w.-]+\.ya?ml$/.test(workflow)) return "workflow must be a file name, such as nightly.yml";
  if (typeof ref !== "string" || !REF.test(ref)) return "ref must be a branch or tag, such as main";
  const timing = parseTiming(cron, timezone);
  return typeof timing === "string" ? timing : { workflow, ref, ...timing };
}

/** Checks when a schedule runs. Returns a message if something's wrong. */
export function parseTiming(cron: unknown, timezone: unknown): { cron: string; timezone: string } | string {
  if (typeof cron !== "string" || typeof timezone !== "string") return "cron and timezone must be strings";
  if (cron.length > 200) return "cron is too long";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone });
  } catch {
    return "timezone must be an IANA name, such as Europe/London or UTC";
  }
  try {
    const now = Date.now();
    nextSlot(cron, timezone, now);
    if (shortestGap(cron, timezone, now) < MIN_GAP_MINUTES * 60_000) return `Runs must be at least ${MIN_GAP_MINUTES} minutes apart`;
  } catch (e) {
    if (e instanceof NoMatch) return e.message;
    return "That cron expression isn't valid. It needs five parts: minute, hour, day, month and weekday, such as 0 2 * * *";
  }
  return { cron, timezone };
}

export const json = (data: object) => Response.json(data, { headers: { "cache-control": "no-store" } });

export function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}
