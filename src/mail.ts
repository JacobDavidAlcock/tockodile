import { DurableObject, waitUntil } from "cloudflare:workers";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Alert } from "./alerts";
import { EmailError, LIMITS, type Problem, problemEmail, sendEmail, SITE, welcomeEmail } from "./email";
import { GitHub, GitHubError, type RepoRef, verifiedEmail } from "./github";
import { scrub, tell, tellError, today } from "./ops";
import type { Session } from "./session";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** For everyone together. Our Resend account also serves other products, so this keeps us to a small part of it. */
export const DAILY_CAP = 200;
/** Welcomes stop here, so that a rush of sign-ups always leaves the other half for problems with jobs. */
export const WELCOME_CAP = 100;
/** About ten hours in all. Resend refuses duplicates for 24 hours, so a retry can't send a second copy. */
const RETRY_DELAYS = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR];
/** The problems worth an email. The others are about a job that may still start or finish. */
const EMAILED: Alert["kind"][] = ["missed", "failure", "cancelled", "timed_out", "ended"];

export const mailStub = (env: Env) => env.MAIL.get(env.MAIL.idFromName("mail"), { locationHint: "enam" });

// ── For the rest of the code. These return at once and never throw: email mustn't delay or break anything else ──

/** Sends the welcome email, unless this person has had it or GitHub won't give us a verified address. */
export function welcome(env: Env, { id, token }: Session): void {
  inBackground(env, "Sending a welcome email", async () => {
    if (!id || !(await mailStub(env).wantsWelcome(id))) return;
    const email = await verifiedEmail(token);
    if (email) await mailStub(env).welcome(id, email);
  });
}

/** Notes who last saved a job, if the repository has nowhere to send alerts. */
export function rememberSaver(env: Env, { id, login, token }: Session, repoId: number, hasAlerts: () => Promise<boolean>): void {
  inBackground(env, "Saving who to email", async () => {
    if (!id || (await hasAlerts())) return;
    const email = (await mailStub(env).wantsProblems(id)) ? await verifiedEmail(token) : null;
    await mailStub(env).setContact(repoId, id, login, email);
  });
}

/** Emails a repository's contact about a problem, within the limits. */
export function emailProblem(env: Env, repo: RepoRef, problem: Problem): void {
  if (EMAILED.includes(problem.kind)) inBackground(env, "Emailing about a job", () => mailStub(env).problem(repo, problem));
}

/** Deletes a repository's contact, once there's nothing to email them about. */
export function dropContact(env: Env, repoId: number): void {
  inBackground(env, "Deleting an email address", () => mailStub(env).dropContact(repoId));
}

function inBackground(env: Env, what: string, work: () => Promise<void>): void {
  if (env.RESEND_API_KEY) waitUntil(work().catch((e) => tellError(env, what, e)));
}

// ── The link that stops emails ──

const STOP = /^\/email\/stop\/([1-9]\d{0,14})-([0-9a-f]{40})$/;

export const stopLink = (env: Env, user: number) => `${SITE}/email/stop/${user}-${signature(env, user)}`;

/**
 * Answers the link in emails, with no sign-in. Opening it changes nothing, because mail scanners open links.
 * The page's button and mail apps' own unsubscribe buttons POST to it.
 */
export async function stopRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const match = path.match(STOP);
  if (!match || !["GET", "HEAD", "POST"].includes(request.method)) return null;
  const user = Number(match[1]);
  if (!timingSafeEqual(Buffer.from(signature(env, user)), Buffer.from(match[2]!))) return null;
  const stopping = request.method === "POST";
  if (stopping) await mailStub(env).stop(user);
  const page = await env.ASSETS.fetch(new URL(stopping ? "/emails-stopped" : "/stop-emails", request.url));
  const headers = new Headers(page.headers);
  // The address is a secret, so don't pass it to other sites or keep a copy.
  headers.set("referrer-policy", "no-referrer");
  headers.set("cache-control", "no-store");
  return new Response(page.body, { status: page.status, headers });
}

function signature(env: Env, user: number): string {
  // An empty secret would make links forgeable, so refuse to run without a real one.
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  return createHmac("sha256", env.SESSION_SECRET).update(`stop-emails:${user}`).digest("hex").slice(0, 40);
}

/** `body` is JSON: a Problem, or the address for a welcome. */
type OutboxRow = { id: string; user: number; repo: number | null; body: string; attempts: number };

/**
 * One object for the whole service. It holds every email address we keep, so that one request can delete a
 * person's, and counts every email, so that one cap covers them all. `user` is a GitHub user ID.
 */
export class Mail extends DurableObject<Env> {
  #sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS contacts (repo INTEGER PRIMARY KEY, user INTEGER NOT NULL, login TEXT NOT NULL, email TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS welcomed (user INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS stopped (user INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS emailed (repo INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, user INTEGER NOT NULL, repo INTEGER, body TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL
      );
    `);
  }

  wantsWelcome(user: number): boolean {
    return this.#sql.exec("SELECT 1 FROM welcomed WHERE user = ?", user).toArray().length === 0;
  }

  async welcome(user: number, email: string): Promise<void> {
    if (!this.wantsWelcome(user) || !this.#underCap(true)) return;
    this.#sql.exec("INSERT INTO welcomed (user) VALUES (?)", user);
    this.#queue(`welcome-${user}`, user, null, email);
  }

  wantsProblems(user: number): boolean {
    return this.#sql.exec("SELECT 1 FROM stopped WHERE user = ?", user).toArray().length === 0;
  }

  /** With no address, this only forgets anyone who saved a job before, because they're no longer the last. */
  setContact(repo: number, user: number, login: string, email: string | null): void {
    if (this.#contact(repo)?.user !== user) this.dropContact(repo);
    if (!email || !this.wantsProblems(user)) return;
    this.#sql.exec("INSERT OR REPLACE INTO contacts (repo, user, login, email) VALUES (?, ?, ?, ?)", repo, user, login, email);
  }

  async problem(repo: RepoRef, problem: Problem): Promise<void> {
    const contact = this.#contact(repo.id);
    if (!contact) return;
    const now = Date.now();
    this.#forgetOldLimits();
    const sent = (since: number) => this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM emailed WHERE repo = ? AND at > ?", repo.id, since).one().n;
    if (sent(now - DAY) >= LIMITS.perDay || sent(0) >= LIMITS.per30Days || !this.#underCap(false)) return;
    this.#sql.exec("INSERT INTO emailed (repo, at) VALUES (?, ?)", repo.id, now);
    this.#queue(`problem-${crypto.randomUUID()}`, contact.user, repo.id, problem);
  }

  /** Forgets who to email about a repository. The limit stays, so saving a job again doesn't reset it. */
  dropContact(repo: number): void {
    this.#sql.exec("DELETE FROM contacts WHERE repo = ?", repo);
    this.#sql.exec("DELETE FROM outbox WHERE repo = ?", repo);
  }

  /** Forgets everything about these repositories. Called when the App is uninstalled from them. */
  forgetRepos(repos: number[]): void {
    for (const repo of repos) {
      this.dropContact(repo);
      this.#sql.exec("DELETE FROM emailed WHERE repo = ?", repo);
    }
  }

  /** Forgets a person who took back the App's access to their account. A request to stop emails still counts. */
  forgetPerson(user: number): void {
    for (const table of ["contacts", "welcomed", "outbox"]) this.#sql.exec(`DELETE FROM ${table} WHERE user = ?`, user);
  }

  /** Stops emails about problems to this person, for every repository. */
  stop(user: number): void {
    this.#sql.exec("INSERT OR IGNORE INTO stopped (user) VALUES (?)", user);
    this.#sql.exec("DELETE FROM contacts WHERE user = ?", user);
    this.#sql.exec("DELETE FROM outbox WHERE user = ? AND repo IS NOT NULL", user);
  }

  override async alarm(): Promise<void> {
    const due = this.#sql
      .exec<OutboxRow>("SELECT id, user, repo, body, attempts FROM outbox WHERE next_try <= ? ORDER BY next_try LIMIT 50", Date.now())
      .toArray();
    // Here too, so that a repository with no more problems is forgotten.
    this.#forgetOldLimits();
    // One at a time, because our other products share Resend's limit on requests a second.
    for (const row of due) {
      const delay = RETRY_DELAYS[row.attempts];
      // Moved on first, so an unexpected error can't make the alarm loop.
      this.#sql.exec("UPDATE outbox SET attempts = attempts + 1, next_try = ? WHERE id = ?", Date.now() + (delay ?? HOUR), row.id);
      try {
        await this.#send(row);
      } catch (e) {
        const known = e instanceof EmailError || e instanceof GitHubError;
        if (known && e.retryable && delay !== undefined) continue;
        if (known) {
          await tell(this.env, {
            kind: "email",
            title: "An email couldn't be sent",
            fields: { Reason: scrub(e.message), "Tries so far": row.attempts + 1 },
            note: "We've given up on it. You'll hear about each reason at most once an hour.",
            key: `email:${e.message}`,
          });
        } else await tellError(this.env, "Sending an email", e);
      }
      this.#sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
    }
    this.#arm();
  }

  async #send(row: OutboxRow): Promise<void> {
    if (row.repo === null) return sendEmail(this.env, JSON.parse(row.body) as string, welcomeEmail(), row.id);
    const problem = JSON.parse(row.body) as Problem;
    const contact = this.#contact(row.repo);
    if (!contact) return;
    // They may have lost access since they saved a job, and the names in a private repository aren't theirs to see.
    if (!(await new GitHub(this.env, { id: row.repo, name: problem.repo }).canWrite(contact.user, contact.login))) return this.dropContact(row.repo);
    // While we asked, they may have stopped emails, or someone else may have saved a job.
    const still = this.#contact(row.repo);
    if (still?.user === contact.user) await sendEmail(this.env, still.email, problemEmail(problem, stopLink(this.env, still.user)), row.id);
  }

  /** Counts an email towards today's caps. If one has been reached, returns false and tells us, once a day for each cap. */
  #underCap(welcome: boolean): boolean {
    const saved = this.ctx.storage.kv.get<{ day: string; sent: number; told: boolean; welcomes?: number; toldWelcomes?: boolean }>("cap");
    const cap = saved?.day === today() ? saved : { day: today(), sent: 0, told: false };
    // Older counts don't say how many were welcomes. Taking them all as welcomes keeps the share for problems safe.
    const { welcomes = cap.sent, toldWelcomes = false } = cap;
    const full = cap.sent >= DAILY_CAP;
    if (!full && !(welcome && welcomes >= WELCOME_CAP)) {
      this.ctx.storage.kv.put("cap", { ...cap, sent: cap.sent + 1, welcomes: welcomes + Number(welcome) });
      return true;
    }
    if (full ? !cap.told : !toldWelcomes) {
      this.ctx.storage.kv.put("cap", { ...cap, ...(full ? { told: true } : { toldWelcomes: true }) });
      this.ctx.waitUntil(tell(this.env, {
        kind: "email",
        title: full ? "Tockodile has reached its daily email limit" : "Tockodile has reached its daily limit for welcome emails",
        fields: { "Emails today": cap.sent },
        note: full
          ? "It won't send any more until midnight UTC. Jobs still start as usual."
          : "It won't send any more welcomes until midnight UTC. Emails about problems with jobs still go out.",
      }));
    }
    return false;
  }

  #forgetOldLimits(): void {
    this.#sql.exec("DELETE FROM emailed WHERE at <= ?", Date.now() - 30 * DAY);
  }

  #queue(id: string, user: number, repo: number | null, body: Problem | string): void {
    this.#sql.exec("INSERT OR IGNORE INTO outbox (id, user, repo, body, next_try) VALUES (?, ?, ?, ?, ?)", id, user, repo, JSON.stringify(body), Date.now());
    this.#arm();
  }

  #arm(): void {
    const { at } = this.#sql.exec<{ at: number | null }>("SELECT MIN(next_try) AS at FROM outbox").one();
    if (at !== null) void this.ctx.storage.setAlarm(at);
  }

  #contact = (repo: number) =>
    this.#sql.exec<{ user: number; login: string; email: string }>("SELECT user, login, email FROM contacts WHERE repo = ?", repo).toArray()[0];
}
