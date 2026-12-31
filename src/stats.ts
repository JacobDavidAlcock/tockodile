import { DurableObject, waitUntil } from "cloudflare:workers";
import { clientIp } from "./agent";
import { nextSlot } from "./cron";
import { type OpsEvent, opsStub, tellError, today } from "./ops";

const DAY = 86_400_000;
const REPORT_DAYS = 28;
/** Daily totals and people are kept this long. People count from when they last signed in. */
const KEEP_DAYS = 365;
/** So that made-up sources can't fill the table. */
const MAX_SOURCES_A_DAY = 200;
/** A weekly job may first run 6 days after it's saved and next on day 13, so "a week later" is only fair to ask after two. The same goes for monthly ones. */
const WEEK = { after: 7, askAfter: 14 };
const MONTH = { after: 30, askAfter: 45 };

export const statsStub = (env: Env) => env.STATS.get(env.STATS.idFromName("stats"), { locationHint: "enam" });

// ── For the rest of the code. These return at once and never throw: counting mustn't delay or break anything else ──

/** Counts a page view. Only the page and the site they came from, so there's nothing about the person. */
export function countVisit(request: Request, env: Env, page: string): void {
  if (!isPerson(request)) return;
  inBackground(env, async () => {
    if (!(await env.AGENT_LIMIT.limit({ key: `visit:${clientIp(request)}` })).success) return;
    await statsStub(env).visit(page, source(request));
  });
}

/** Counts someone leaving for GitHub to sign in. */
export function countStart(request: Request, env: Env): void {
  if (isPerson(request)) inBackground(env, () => statsStub(env).count("start"));
}

/** Notes that someone finished signing in. With Global Privacy Control on, they're only part of the day's total. */
export function countSignIn(request: Request, env: Env, user: number): void {
  inBackground(env, () => statsStub(env).signedIn(user, request.headers.get("sec-gpc") === "1"));
}

/** Notes that someone has a repository they can use. */
export const countRepository = (env: Env, user: number) => inBackground(env, () => statsStub(env).choseRepository(user));
export const countJob = (env: Env, user: number, repo: number) => inBackground(env, () => statsStub(env).savedJob(user, repo));

function inBackground(env: Env, work: () => Promise<void>): void {
  waitUntil(work().catch((e) => tellError(env, "Counting how Tockodile is used", e)));
}

/** Browsers say when someone opens a page. Most bots don't, and the polite ones give their name. */
export function isPerson({ method, headers }: Request): boolean {
  return (
    method === "GET" &&
    headers.get("sec-fetch-dest") === "document" &&
    headers.get("sec-fetch-mode") === "navigate" &&
    !/prefetch|prerender/i.test(`${headers.get("sec-purpose")}${headers.get("purpose")}`) &&
    !/bot|crawl|spider|headless|preview/i.test(headers.get("user-agent") ?? "")
  );
}

/** The site that linked here, such as news.ycombinator.com. Never the full address. Null if they were already on ours. */
export function source(request: Request): string | null {
  const url = new URL(request.url);
  const from = request.headers.get("referer") ?? "";
  const linked = URL.canParse(from) ? new URL(from).hostname : "";
  if (linked === url.hostname || request.headers.get("sec-fetch-site") === "same-origin") return null;
  const name = (linked || (url.searchParams.get("utm_source") ?? "")).toLowerCase().replace(/^www\./, "");
  return /^[a-z0-9][a-z0-9.-]{0,60}$/.test(name) ? name : "Unknown";
}

type Step = "chose" | "saved" | "worked";
type Person = { user: number; seen: string; signed_in: string; chose: string | null; saved: string | null; worked: string | null; week: number; month: number };

const daysBefore = (day: string, n: number) => today(Date.parse(day) - n * DAY);

/**
 * One object for the whole service. It counts page views, and notes the day that each person first reached each
 * step, to show where people give up. A person is a GitHub ID, and nothing here has a name or an address.
 */
export class Stats extends DurableObject<Env> {
  #sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS counts (day TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind, name));
      CREATE TABLE IF NOT EXISTS people (
        user INTEGER PRIMARY KEY, seen TEXT NOT NULL, signed_in TEXT NOT NULL, chose TEXT, saved TEXT, worked TEXT,
        week INTEGER NOT NULL DEFAULT 0, month INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS savers (repo INTEGER NOT NULL, user INTEGER NOT NULL, PRIMARY KEY (repo, user));
      CREATE TABLE IF NOT EXISTS working (repo INTEGER PRIMARY KEY);
    `);
    // Someone may have been added to the list since they were last counted.
    for (const user of this.#leftOut()) this.forgetPerson(user);
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await this.#arm();
    });
  }

  /** Us, and anyone who has asked not to be counted. */
  #leftOut = () => this.env.NOT_COUNTED.split(",").map(Number).filter(Boolean);
  #arm = () => this.ctx.storage.setAlarm(nextSlot("0 9 * * 1", "Europe/London", Date.now()));

  count(kind: "page" | "source" | "start" | "signin", name = ""): void {
    this.#sql.exec("INSERT INTO counts VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1", today(), kind, name);
  }

  visit(page: string, from: string | null): void {
    this.count("page", page);
    if (!from) return;
    const known = this.#sql.exec("SELECT 1 FROM counts WHERE day = ? AND kind = 'source' AND name = ?", today(), from).toArray().length;
    const { n } = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM counts WHERE day = ? AND kind = 'source'", today()).one();
    this.count("source", known || n < MAX_SOURCES_A_DAY ? from : "Unknown");
  }

  signedIn(user: number, optedOut: boolean): void {
    this.count("signin");
    if (optedOut) return this.forgetPerson(user);
    if (this.#leftOut().includes(user)) return;
    this.#sql.exec("INSERT INTO people (user, seen, signed_in) VALUES (?1, ?2, ?2) ON CONFLICT DO UPDATE SET seen = ?2", user, today());
  }

  choseRepository(user: number): void {
    this.#reached("chose", user);
  }

  savedJob(user: number, repo: number): void {
    if (!this.#sql.exec("SELECT 1 FROM people WHERE user = ?", user).toArray().length) return;
    this.#reached("chose", user);
    this.#reached("saved", user);
    this.#sql.exec("INSERT OR IGNORE INTO savers (repo, user) VALUES (?, ?)", repo, user);
    if (this.#sql.exec("SELECT 1 FROM working WHERE repo = ?", repo).toArray().length) this.#reached("worked", user);
  }

  /** A job in this repository has worked for the first time. */
  worked(repo: number): void {
    this.#sql.exec("INSERT OR IGNORE INTO working (repo) VALUES (?)", repo);
    for (const user of this.#savers(repo)) this.#reached("worked", user);
  }

  /** Jobs in this repository started on this day. */
  active(repo: number, day: string): void {
    for (const user of this.#savers(repo)) {
      this.#sql.exec("UPDATE people SET week = 1 WHERE user = ? AND saved <= ?", user, daysBefore(day, WEEK.after));
      this.#sql.exec("UPDATE people SET month = 1 WHERE user = ? AND saved <= ?", user, daysBefore(day, MONTH.after));
    }
  }

  /** Forgets which people saved jobs in these repositories. Called when the App is uninstalled from them. */
  forgetRepos(repos: number[]): void {
    for (const repo of repos) for (const table of ["savers", "working"]) this.#sql.exec(`DELETE FROM ${table} WHERE repo = ?`, repo);
  }

  forgetPerson(user: number): void {
    for (const table of ["people", "savers"]) this.#sql.exec(`DELETE FROM ${table} WHERE user = ?`, user);
  }

  override async alarm(): Promise<void> {
    const old = daysBefore(today(), KEEP_DAYS);
    this.#sql.exec("DELETE FROM counts WHERE day < ?", old);
    this.#sql.exec("DELETE FROM people WHERE seen < ?", old);
    this.#sql.exec("DELETE FROM savers WHERE user NOT IN (SELECT user FROM people)");
    const report = this.report();
    // If Discord is down this throws, and Cloudflare runs the alarm again.
    if (report) await opsStub(this.env).notify(report);
    await this.#arm();
  }

  /** The weekly message, or null if nobody came. */
  report(now = today()): OpsEvent | null {
    const [from, to] = [daysBefore(now, REPORT_DAYS), daysBefore(now, 1)];
    const top = (kind: string) =>
      this.#sql.exec<{ name: string; n: number }>("SELECT name, SUM(n) AS n FROM counts WHERE kind = ? AND day BETWEEN ? AND ? GROUP BY name ORDER BY n DESC, name", kind, from, to).toArray();
    const total = (kind: string) => top(kind).reduce((sum, { n }) => sum + n, 0);
    const people = this.#sql.exec<Person>("SELECT * FROM people").toArray();
    const recent = people.filter((p) => p.signed_in >= from && p.signed_in <= to);
    const reached = (step: Step) => recent.filter((p) => p[step]).length;
    const [views, starts, signIns, chose, saved, worked] = [total("page"), total("start"), total("signin"), reached("chose"), reached("saved"), reached("worked")];
    if (!views && !starts && !recent.length) return null;

    const steps: [name: string, reached: number, of: number][] = [
      // Someone can come back from GitHub just after midnight, or start twice.
      ["Finished signing in", Math.min(signIns, starts), starts],
      ["Chose a repository", chose, recent.length],
      ["Saved a job", saved, chose],
      ["Had a job work", worked, saved],
    ];
    const worst = steps.reduce((a, b) => (b[2] - b[1] > a[2] - a[1] ? b : a));
    const share = (n: number, of: number) => (of ? `${n} of ${of} (${Math.round((n / of) * 100)}%)` : "Nobody yet");
    const stayed = (key: "week" | "month", { askAfter }: typeof WEEK) => {
      const asked = people.filter((p) => p.saved && p.saved <= daysBefore(now, askAfter) && p.saved > daysBefore(now, askAfter + 90));
      return asked.length ? share(asked.filter((p) => p[key]).length, asked.length) : "Too early to say";
    };
    const names = (kind: string) => top(kind).slice(0, 5).map(({ name, n }) => `${name} ${n}`).join(", ") || "Nothing yet";
    const [signIn, ...rest] = steps.map(([name, n, of]) => [name, share(n, of)] as const);
    const date = (day: string) => new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    return {
      kind: "funnel",
      title: `Where people stop, ${date(from)} to ${date(to)}`,
      fields: {
        "Page views": views,
        "Selected Continue with GitHub": starts,
        [signIn![0]]: signIn![1],
        "New people": recent.length,
        ...Object.fromEntries(rest),
        "Still running a week later": stayed("week", WEEK),
        "Still running a month later": stayed("month", MONTH),
        "Biggest drop": worst[2] > worst[1] ? `${worst[2] - worst[1]} of ${worst[2]} stopped before “${worst[0]}”` : "None",
        "Top pages": names("page"),
        "Came from": names("source"),
      },
      note: "Page views aren't unique people. Sign-ins include people coming back. Each later step is out of those who reached the one before.",
    };
  }

  #savers = (repo: number) => this.#sql.exec<{ user: number }>("SELECT user FROM savers WHERE repo = ?", repo).toArray().map((r) => r.user);

  /** Keeps the first day. Someone who was never counted stays that way. */
  #reached(step: Step, user: number): void {
    this.#sql.exec(`UPDATE people SET ${step} = COALESCE(${step}, ?) WHERE user = ?`, today(), user);
  }
}
