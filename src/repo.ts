import { DurableObject } from "cloudflare:workers";
import { randomBytes } from "node:crypto";
import { type Alert, alertService, endedAs, fixFor, savedAlert, sendAlert } from "./alerts";
import { nextSlot } from "./cron";
import { GitHub, GitHubError, isInstalled, type RepoRef } from "./github";
import { hash, newKey } from "./keys";
import { dropContact, emailProblem, mailStub } from "./mail";
import { MIN_GAP_MINUTES } from "./shared";
import { statsStub } from "./stats";
import { accountLink, describeCron, NO_USAGE, opsStub, tell, tellError, today, type Usage } from "./ops";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Waits between attempts to start a workflow. About half an hour in all. */
const RETRY_DELAYS = [15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 5 * MINUTE, 5 * MINUTE, 5 * MINUTE, 5 * MINUTE];
/** Failed attempts before saying a job is late, while still retrying. */
const LATE_AFTER_ATTEMPTS = 4;
/** How long a run can sit in GitHub's queue before we say so. */
const START_DEADLINE = 10 * MINUTE;
/** GitHub's webhook normally reports the result. This poll covers lost webhooks. */
const BACKSTOP_INTERVAL = HOUR;
/** GitHub ends every run within 35 days. */
const WATCH_LIMIT = 36 * DAY;
const ALERT_ATTEMPTS = 12;
const RUNS_KEPT = 50;
const MAX_SCHEDULES = 20;
const MAX_KEYS = 10;
/** Saving a job sets when it next starts, so without a limit, saving over and over could start jobs far too often. */
const MAX_SAVES_PER_HOUR = 40;
/** How long to trust GitHub's answer that the person who approved a key can still write to the repository. */
const APPROVER_CHECK = 5 * MINUTE;
/** Daily checks in a row that must find the App gone before we delete anything, in case GitHub is wrong for a while. */
const MISSING_CHECKS = 3;
/** Each job's share of the history is at least this, so a busy job can't push out a quiet one's last result. */
const MIN_RUNS_SHOWN = 10;
const MAX_MANUAL_PER_HOUR = 10;
/** "Run now" is refused this close to a start, so the two can't be mistaken for each other. */
const CLOSE_TO_START = 2 * MINUTE;

const NOT_STARTED = ["queued", "requested", "waiting", "pending"];
const FINE = ["success", "neutral", "skipped"];

export type ScheduleInput = {
  workflow: string;
  ref: string;
  cron: string;
  timezone: string;
};

export type AgentAction = { do: "list" } | { do: "delete"; name: string } | { do: "put"; name: string; input: ScheduleInput };

interface StoredKey {
  id: string;
  /** Null until the agent collects the key. */
  hash: string | null;
  /** The name the agent gave itself. */
  client: string;
  /** The GitHub login of the person who approved it. */
  by: string;
  /** Their GitHub ID. Keys made before we stored it get it when they're next used. */
  byId?: number;
  created: string;
  /** The day it was last used. */
  used: string | null;
}

type ScheduleRow = ScheduleInput & { name: string; next_slot: number };

type RunRow = {
  id: number;
  schedule: string;
  slot: number;
  workflow: string;
  ref: string;
  timezone: string;
  state: "pending" | "running" | "done";
  attempts: number;
  first_attempt_at: number | null;
  dispatched_at: number | null;
  run_id: number | null;
  url: string | null;
  conclusion: string | null;
  error: string | null;
  late_alerted: number;
  next_check: number;
  /** 1 if a person pressed "Run now". `slot` is then the time they pressed it. */
  manual: number;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** A run, as the page and agents see it. */
const shown = (r: RunRow) => ({
  schedule: r.schedule,
  due: iso(r.slot),
  dispatched: iso(r.dispatched_at),
  state: r.state,
  conclusion: r.conclusion,
  attempts: r.attempts,
  error: r.error,
  fix: r.error ? (fixFor(r.error, r) ?? null) : null,
  url: r.url,
  manual: r.manual === 1,
});

/**
 * Holds every schedule for one GitHub repository and starts them on time.
 *
 * An object has only one alarm, so it's always set for whichever comes first:
 * the next slot, the next check on a run, the next alert to send, or the daily check that the App is still installed.
 */
export class Repo extends DurableObject<Env> {
  #sql = this.ctx.storage.sql;
  #github?: GitHub;
  /** When to next ask GitHub about each key's approver, by key ID. */
  #approvers = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        name TEXT PRIMARY KEY, workflow TEXT NOT NULL, ref TEXT NOT NULL,
        cron TEXT NOT NULL, timezone TEXT NOT NULL, next_slot INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY, schedule TEXT NOT NULL, slot INTEGER NOT NULL,
        workflow TEXT NOT NULL, ref TEXT NOT NULL, timezone TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        first_attempt_at INTEGER, dispatched_at INTEGER, run_id INTEGER, url TEXT,
        conclusion TEXT, error TEXT, late_alerted INTEGER NOT NULL DEFAULT 0,
        next_check INTEGER NOT NULL, UNIQUE (schedule, slot)
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY, text TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL
      );
    `);
    // Added after the first repositories were set up.
    if (!this.#sql.exec<{ name: string }>("PRAGMA table_info(runs)").toArray().some((c) => c.name === "manual")) {
      this.#sql.exec("ALTER TABLE runs ADD COLUMN manual INTEGER NOT NULL DEFAULT 0");
    }
  }

  /** Creates or replaces a schedule, after checking that GitHub has the workflow. */
  async putSchedule(repo: RepoRef, name: string, input: ScheduleInput, announce = true): Promise<{ next: string } | { error: string }> {
    this.#setRepo(repo);
    try {
      await this.#api().checkWorkflow(input.workflow);
    } catch (e) {
      if (e instanceof GitHubError) return { error: `Can't find ${input.workflow} in ${repo.name}. ${e.message}` };
      throw e;
    }
    const others = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM schedules WHERE name != ?", name).one().n;
    if (others >= MAX_SCHEDULES) return { error: `A repository can have up to ${MAX_SCHEDULES} schedules` };
    const isNew = this.#sql.exec("SELECT 1 FROM schedules WHERE name = ?", name).toArray().length === 0;
    const now = Date.now();
    const saves = (this.ctx.storage.kv.get<number[]>("saves") ?? []).filter((at) => at > now - HOUR);
    if (saves.length >= MAX_SAVES_PER_HOUR) return { error: `Jobs in one repository can be saved up to ${MAX_SAVES_PER_HOUR} times an hour. Try again later` };
    this.ctx.storage.kv.put("saves", [...saves, now]);
    // The minimum gap also counts from the job's last start, or changing its time could start it every minute.
    const { last } = this.#sql.exec<{ last: number | null }>("SELECT MAX(slot) AS last FROM runs WHERE schedule = ? AND manual = 0", name).one();
    const next = nextSlot(input.cron, input.timezone, Math.max(now, (last ?? 0) + MIN_GAP_MINUTES * MINUTE - SECOND));
    this.#sql.exec(
      "INSERT OR REPLACE INTO schedules (name, workflow, ref, cron, timezone, next_slot) VALUES (?, ?, ?, ?, ?, ?)",
      name, input.workflow, input.ref, input.cron, input.timezone, next,
    );
    this.#arm();
    if (isNew && announce) {
      // The owner only: repository and workflow names can be private.
      const account = repo.name.split("/")[0]!;
      this.ctx.waitUntil(tell(this.env, {
        kind: "schedule",
        title: "New schedule",
        fields: { Account: account, Runs: describeCron(input.cron), Timezone: input.timezone, "Schedules in this repository": others + 1 },
        link: accountLink(account),
      }));
    }
    return { next: new Date(next).toISOString() };
  }

  /**
   * Starts a job now because a person asked. It tries once and sends no alerts, because they're watching.
   * The next scheduled start isn't touched.
   */
  async runNow(repo: RepoRef, name: string): Promise<{ started: true } | { error: string }> {
    this.#setRepo(repo);
    const s = this.#sql.exec<ScheduleRow>("SELECT * FROM schedules WHERE name = ?", name).toArray()[0];
    if (!s) return { error: `There's no job called ${name}. Reload the page` };
    const now = Date.now();
    const count = (sql: string, ...values: (string | number)[]) => this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...values).one().n;
    if (count("runs WHERE schedule = ? AND state != 'done'", name)) return { error: `${name} is already running` };
    // A retry looks for a run it may have started, and must not find this one.
    if (count("runs WHERE workflow = ? AND state = 'pending'", s.workflow)) return { error: `Tockodile is already starting ${s.workflow}. Wait for that first` };
    if (count("schedules WHERE workflow = ? AND next_slot <= ?", s.workflow, now + CLOSE_TO_START)) {
      return { error: `${s.workflow} is about to start by itself, in under two minutes` };
    }
    if (count("runs WHERE manual = 1 AND slot > ?", now - HOUR) >= MAX_MANUAL_PER_HOUR) {
      return { error: `You can use Run now up to ${MAX_MANUAL_PER_HOUR} times an hour in each repository. Try again later` };
    }
    // A job can't have two runs with the same time.
    const last = this.#sql.exec<{ slot: number | null }>("SELECT MAX(slot) AS slot FROM runs WHERE schedule = ?", name).one().slot;
    const slot = Math.max(now, (last ?? 0) + 1);
    // Saved first, so a second click is refused. late_alerted stops the alert about GitHub's queue.
    const { id } = this.#sql.exec<{ id: number }>(
      `INSERT INTO runs (schedule, slot, workflow, ref, timezone, attempts, late_alerted, next_check, manual)
        VALUES (?, ?, ?, ?, ?, 1, 1, ?, 1) RETURNING id`,
      name, slot, s.workflow, s.ref, s.timezone, now + MINUTE,
    ).one();
    this.#prune(name);
    this.#arm();
    try {
      const started = await this.#api().dispatch(s.workflow, s.ref);
      const at = Date.now();
      this.#sql.exec(
        "UPDATE runs SET state = 'running', run_id = ?, url = ?, dispatched_at = ?, error = NULL, next_check = ? WHERE id = ?",
        started.id, started.url, at, at + START_DEADLINE, id,
      );
      this.#count("started");
      return { started: true };
    } catch (e) {
      const message = e instanceof GitHubError ? e.message : "Something went wrong in Tockodile";
      this.#sql.exec("UPDATE runs SET state = 'done', conclusion = 'missed', error = ? WHERE id = ?", message, id);
      if (!(e instanceof GitHubError)) throw e;
      return { error: message };
    } finally {
      this.#arm();
    }
  }

  hasAlerts(): boolean {
    return this.#alertUrl() !== undefined;
  }

  wasAsked(): boolean {
    return this.ctx.storage.kv.get("asked") === true;
  }

  /** Notes that this repository's people have been asked where they heard about us. Returns false if they already had. */
  markAsked(): boolean {
    if (this.wasAsked()) return false;
    this.ctx.storage.kv.put("asked", true);
    return true;
  }

  /** Sets where this repository's alerts go, once a test message has been accepted. */
  async putAlerts(repo: RepoRef, url: string): Promise<{ alerts: string } | { error: string }> {
    const service = alertService(url);
    if (!service) return { error: "That isn't a Slack or Discord incoming webhook URL" };
    try {
      await sendAlert(url, { kind: "test", repo: repo.name, at: Date.now() });
    } catch {
      return { error: `${service} didn't accept a test message. Check the webhook URL` };
    }
    this.#setRepo(repo);
    this.ctx.storage.kv.put("alerts", url);
    this.ctx.storage.kv.delete("alertsFailing");
    this.#arm();
    dropContact(this.env, repo.id);
    return { alerts: service };
  }

  /** Forgets everything about the repository. Called when the App is uninstalled from it. */
  clear(): void {
    // Rows, not deleteAll(), because an alarm may be part-way through and still need the tables.
    this.#sql.exec("DELETE FROM schedules");
    this.#sql.exec("DELETE FROM runs");
    this.#sql.exec("DELETE FROM alerts");
    this.ctx.storage.kv.delete("alerts");
    this.ctx.storage.kv.delete("alertsFailing");
    this.ctx.storage.kv.delete("repo");
    this.ctx.storage.kv.delete("keys");
    this.ctx.storage.kv.delete("asked");
    this.ctx.storage.kv.delete("worked");
    this.ctx.storage.kv.delete("saves");
    this.ctx.storage.kv.delete("installed");
    this.#github = undefined;
    this.#arm();
  }

  /** Makes room for a key that lets an agent manage this repository's schedules. The agent collects it later. */
  reserveKey(repo: RepoRef, client: string, by: string, byId?: number): { id: string } | { error: string } {
    const keys = this.#keys();
    if (keys.length >= MAX_KEYS) return { error: `A repository can have up to ${MAX_KEYS} agent keys. Revoke one at /app first` };
    this.#setRepo(repo);
    const id = randomBytes(6).toString("hex");
    this.#saveKeys([...keys, { id, hash: null, client, by, byId, created: new Date().toISOString(), used: null }]);
    this.#arm();
    return { id };
  }

  /** Makes a reserved key and returns it, once. Only its hash is kept. Returns null if it's been collected or revoked. */
  collectKey(id: string): string | null {
    const keys = this.#keys();
    const reserved = keys.find((k) => k.id === id && k.hash === null);
    const repo = this.#repo();
    if (!reserved || !repo) return null;
    const key = newKey(this.env, repo.id);
    reserved.hash = hash(key);
    this.#saveKeys(keys);
    return key;
  }

  /** Lists the agent keys, with no hashes. */
  keys() {
    return this.#keys().map(({ hash, byId, ...key }) => ({ ...key, collected: hash !== null }));
  }

  revokeKey(id: string): boolean {
    const keys = this.#keys();
    const key = keys.find((k) => k.id === id);
    if (!key) return false;
    this.#saveKeys(keys.filter((k) => k !== key));
    const account = this.#repo()?.name.split("/")[0];
    this.ctx.waitUntil(tell(this.env, {
      kind: "revoked",
      title: "An AI agent's access was removed",
      fields: { Account: account ?? "Unknown", "Agent calls itself": key.client },
      ...(account && { link: accountLink(account) }),
      key: `key-revoked:${this.ctx.id}`,
    }));
    return true;
  }

  /** Does what an agent asked, or returns null if its key has been revoked or the person who approved it can't write here any more. */
  async withKey(keyHash: string, action: AgentAction) {
    const asked = this.#keys().find((k) => k.hash === keyHash);
    if (!asked || !this.#repo()) return null;
    let approver: number | null;
    try {
      approver = await this.#approver(asked);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      return { unavailable: "GitHub couldn't say whether the person who approved this key can still change the repository. Try again in a minute" };
    }
    if (approver === null) return null;
    // Read again, because the key may have been revoked while GitHub answered.
    const keys = this.#keys();
    const key = keys.find((k) => k.hash === keyHash);
    const repo = this.#repo();
    if (!key || !repo) return null;
    if (key.byId === undefined) {
      key.byId = approver;
      this.#saveKeys(keys);
    }
    if (key.used !== today()) {
      key.used = today();
      this.#saveKeys(keys);
    }
    if (action.do === "list") return { repo: repo.name, ...this.list() };
    if (action.do === "delete") return { deleted: this.deleteSchedule(action.name) };
    return this.putSchedule(repo, action.name, action.input);
  }

  /** Returns the GitHub ID of the person who approved a key, or null if they can't write to the repository now. */
  async #approver(key: StoredKey): Promise<number | null> {
    if (key.byId !== undefined && (this.#approvers.get(key.id) ?? 0) > Date.now()) return key.byId;
    const id = await this.#api().writerId(key.by);
    // A different ID means that someone else has taken their old username.
    if (id === null || (key.byId !== undefined && key.byId !== id)) return null;
    this.#approvers.set(key.id, Date.now() + APPROVER_CHECK);
    return id;
  }

  #keys(): StoredKey[] {
    const keys = this.ctx.storage.kv.get<StoredKey[]>("keys") ?? [];
    // By a day after approval its setup is gone, so a key that wasn't collected never will be.
    return keys.filter((k) => k.hash !== null || Date.now() - Date.parse(k.created) < DAY);
  }

  #saveKeys(keys: StoredKey[]): void {
    this.ctx.storage.kv.put("keys", keys);
  }

  deleteSchedule(name: string): boolean {
    const deleted = this.#sql.exec("DELETE FROM schedules WHERE name = ?", name).rowsWritten > 0;
    this.#sql.exec("DELETE FROM runs WHERE schedule = ?", name);
    this.#arm();
    const repo = this.#repo();
    const left = this.#sql.exec("SELECT 1 FROM schedules LIMIT 1").toArray().length;
    if (repo && deleted && !left) dropContact(this.env, repo.id);
    return deleted;
  }

  /** Everything the page and agents see. `perJob` is how many of each job's latest runs to include. */
  list(perJob?: number) {
    const url = this.#alertUrl();
    const { n } = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM schedules").one();
    const each = perJob ?? Math.max(MIN_RUNS_SHOWN, Math.floor(RUNS_KEPT / Math.max(n, 1)));
    return {
      // The URL is a secret: anyone who has it can post to the channel.
      alerts: url ? alertService(url) : null,
      /** When alerts stopped getting through, if they have. */
      alertsFailing: iso(this.ctx.storage.kv.get<number>("alertsFailing") ?? null),
      schedules: this.#sql
        .exec<ScheduleRow>("SELECT * FROM schedules ORDER BY name")
        .toArray()
        .map(({ next_slot, ...s }) => ({ ...s, next: iso(next_slot) })),
      /** How many runs of each job are kept, so the page knows if there are older ones. */
      counts: Object.fromEntries(
        this.#sql.exec<{ schedule: string; n: number }>("SELECT schedule, COUNT(*) AS n FROM runs GROUP BY schedule").toArray().map((r) => [r.schedule, r.n]),
      ),
      runs: this.#sql
        .exec<RunRow>(
          `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY schedule ORDER BY slot DESC, id DESC) AS place FROM runs)
            WHERE place <= ? ORDER BY slot DESC, id DESC`,
          each,
        )
        .toArray()
        .map(shown),
    };
  }

  /** A job's runs due before a time, newest first. */
  runsBefore(name: string, before: number, limit: number) {
    return this.#sql.exec<RunRow>("SELECT * FROM runs WHERE schedule = ? AND slot < ? ORDER BY slot DESC LIMIT ?", name, before, limit).toArray().map(shown);
  }

  /** Records a result that GitHub sent by webhook, and the repository's name, in case it has changed. Runs we didn't start are ignored. */
  async runCompleted(runId: number, conclusion: string | null, name: string): Promise<void> {
    const run = this.#sql.exec<RunRow>("SELECT * FROM runs WHERE run_id = ? AND state = 'running'", runId).toArray()[0];
    if (!run) return;
    const repo = this.#repo();
    if (repo) this.#setRepo({ ...repo, name });
    this.#finish(run, conclusion);
    await this.#sendAlerts();
    this.#arm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.#queueDueSlots(now);
    const due = this.#sql.exec<RunRow>("SELECT * FROM runs WHERE state != 'done' AND next_check <= ?", now).toArray();
    await Promise.all(
      due.map(async (run) => {
        // Moved on first, so an unexpected error can't make the alarm loop.
        this.#sql.exec("UPDATE runs SET next_check = ? WHERE id = ?", now + 30 * SECOND, run.id);
        try {
          await (run.state === "pending" ? this.#start(run) : this.#check(run));
        } catch (e) {
          await tellError(this.env, "Starting or checking a scheduled job", e);
        }
      }),
    );
    await this.#sendAlerts();
    await this.#reportUsage();
    await this.#checkInstalled();
    this.#arm();
  }

  /**
   * Asks GitHub once a day whether the App is still installed, and forgets the repository if it isn't. GitHub
   * normally tells us, but it doesn't resend a message we missed, or say which repositories someone left out.
   */
  async #checkInstalled(): Promise<void> {
    const check = this.ctx.storage.kv.get<{ next: number; missing: number }>("installed");
    const repo = this.#repo();
    if (!check || !repo || check.next > Date.now()) return;
    // Moved on first, so an error can't make the alarm loop.
    const next = Date.now() + DAY;
    this.ctx.storage.kv.put("installed", { ...check, next });
    try {
      const missing = (await isInstalled(this.env, repo.id)) ? 0 : check.missing + 1;
      // The App may have been uninstalled while GitHub answered.
      if (!this.#repo()) return;
      this.ctx.storage.kv.put("installed", { next, missing });
      if (missing < MISSING_CHECKS) return;
      await Promise.all([mailStub(this.env).forgetRepos([repo.id]), statsStub(this.env).forgetRepos([repo.id])]);
      this.clear();
    } catch (e) {
      // If GitHub is having trouble, tomorrow will do.
      if (!(e instanceof GitHubError)) await tellError(this.env, "Checking that the App is still installed", e);
    }
  }

  #queueDueSlots(now: number): void {
    for (const s of this.#sql.exec<ScheduleRow>("SELECT * FROM schedules WHERE next_slot <= ?", now).toArray()) {
      this.#sql.exec(
        "INSERT OR IGNORE INTO runs (schedule, slot, workflow, ref, timezone, next_check) VALUES (?, ?, ?, ?, ?, ?)",
        s.name, s.next_slot, s.workflow, s.ref, s.timezone, now,
      );
      // Counting from now means that after an outage a job runs once, not once per slot missed.
      this.#sql.exec("UPDATE schedules SET next_slot = ? WHERE name = ?", nextSlot(s.cron, s.timezone, now), s.name);
      this.#prune(s.name);
    }
  }

  #prune(name: string): void {
    this.#sql.exec(
      `DELETE FROM runs WHERE schedule = ?1 AND state = 'done' AND id NOT IN
        (SELECT id FROM runs WHERE schedule = ?1 ORDER BY id DESC LIMIT ${RUNS_KEPT})`,
      name,
    );
  }

  async #start(run: RunRow): Promise<void> {
    if (run.manual) {
      // We stopped part-way through "Run now". It may have started, so don't start it again.
      this.#sql.exec("UPDATE runs SET state = 'done', conclusion = 'missed', error = 'Tockodile was interrupted' WHERE id = ? AND state = 'pending'", run.id);
      return;
    }
    const firstAttempt = run.first_attempt_at ?? Date.now();
    const attempts = run.attempts + 1;
    // Saved before calling GitHub. If we crash mid-call, the next attempt knows to look for a run first.
    this.#sql.exec("UPDATE runs SET attempts = ?, first_attempt_at = ? WHERE id = ?", attempts, firstAttempt, run.id);

    try {
      // A failed attempt may still have started the workflow, for example if the reply was lost.
      const started = (run.attempts > 0 && (await this.#findStarted(run, firstAttempt))) ||
        (await this.#api().dispatch(run.workflow, run.ref));
      const now = Date.now();
      this.#sql.exec(
        "UPDATE runs SET state = 'running', run_id = ?, url = ?, dispatched_at = ?, error = NULL, next_check = ? WHERE id = ?",
        started.id, started.url, now, now + START_DEADLINE, run.id,
      );
      this.#count("started");
      if (run.late_alerted) {
        this.#alert({ ...run, url: started.url }, { kind: "late", fields: { Started: when(now, run.timezone) } });
        // The queue deadline gets its own alert.
        this.#sql.exec("UPDATE runs SET late_alerted = 0 WHERE id = ?", run.id);
      }
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      const delay = e.retryable ? RETRY_DELAYS[attempts - 1] : undefined;
      // Our problem or GitHub's, not a mistake in one person's setup.
      if (e.retryable && (delay === undefined || attempts === LATE_AFTER_ATTEMPTS)) {
        const reason = e.status ? `Error ${e.status}` : "No reply";
        await tell(this.env, {
          kind: "outage",
          title: "GitHub isn't starting jobs",
          link: "https://www.githubstatus.com",
          fields: { "GitHub's answer": reason, "Tries so far": attempts },
          note: "Other jobs may be affected too. You'll hear about each kind of failure at most once an hour.",
          key: `start:${reason}`,
        });
      }
      if (delay === undefined) {
        this.#count("missed");
        this.#sql.exec("UPDATE runs SET state = 'done', conclusion = 'missed', error = ? WHERE id = ?", e.message, run.id);
        const fix = fixFor(e.message, run);
        this.#alert(run, { kind: "missed", fields: { Reason: e.message, ...(fix && { "How to fix it": fix }), Tries: attempts, "Still retrying": "No" } });
        return;
      }
      this.#sql.exec("UPDATE runs SET error = ?, next_check = ? WHERE id = ?", e.message, Date.now() + delay, run.id);
      if (attempts === LATE_AFTER_ATTEMPTS) {
        this.#sql.exec("UPDATE runs SET late_alerted = 1 WHERE id = ?", run.id);
        this.#alert(run, { kind: "retrying", fields: { Reason: e.message, "Tries so far": attempts, "Still retrying": "Yes" } });
      }
    }
  }

  async #findStarted(run: RunRow, since: number): Promise<{ id: number; url: string } | undefined> {
    // A few seconds' slack, in case GitHub's clock is behind ours.
    const candidates = await this.#api().runsStartedSince(run.workflow, since - 5 * SECOND);
    // Another schedule may use the same workflow, so skip runs that are already accounted for.
    const found = candidates.find((c) => this.#sql.exec("SELECT 1 FROM runs WHERE run_id = ?", c.id).toArray().length === 0);
    return found && { id: found.id, url: found.html_url };
  }

  async #check(run: RunRow): Promise<void> {
    const now = Date.now();
    let current;
    try {
      current = await this.#api().getRun(run.run_id!);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      if (e.retryable) {
        this.#sql.exec("UPDATE runs SET next_check = ? WHERE id = ?", now + 5 * MINUTE, run.id);
      } else {
        this.#finish(run, "lost");
      }
      return;
    }
    if (current.status === "completed") return this.#finish(run, current.conclusion);
    if (now - run.dispatched_at! > WATCH_LIMIT) return this.#finish(run, "lost");
    if (NOT_STARTED.includes(current.status ?? "") && !run.late_alerted) {
      this.#sql.exec("UPDATE runs SET late_alerted = 1 WHERE id = ?", run.id);
      this.#alert(run, { kind: "queued" });
    }
    this.#sql.exec("UPDATE runs SET next_check = ? WHERE id = ?", now + BACKSTOP_INTERVAL, run.id);
  }

  #finish(run: RunRow, conclusion: string | null): void {
    const result = conclusion ?? "unknown";
    // The webhook and the backstop poll can overlap. Only the first one counts.
    const { rowsWritten } = this.#sql.exec(
      "UPDATE runs SET state = 'done', conclusion = ? WHERE id = ? AND state = 'running'", result, run.id,
    );
    if (rowsWritten === 0) return;
    this.#count(FINE.includes(result) ? "succeeded" : "failed");
    if (result === "success") this.#worked();
    if (FINE.includes(result) || run.manual) return;
    this.#alert(run, endedAs(result));
  }

  /** Saves an alert about a run, to be sent and retried by #sendAlerts(). With no webhook, the bad ones are emailed. */
  #alert(run: RunRow, { kind, fields }: Pick<Alert, "kind" | "fields">): void {
    const now = Date.now();
    const ref = this.#repo();
    const repo = ref?.name ?? "";
    const alert: Alert = {
      kind,
      job: run.schedule,
      repo,
      at: now,
      link: run.url ?? `https://github.com/${repo}/actions/workflows/${encodeURIComponent(run.workflow)}`,
      fields: { Due: when(run.slot, run.timezone), ...fields },
    };
    if (!this.#alertUrl()) {
      // Not saved, because old news mustn't arrive when someone adds a webhook later.
      if (ref) emailProblem(this.env, ref, alert);
      return;
    }
    this.#sql.exec("INSERT INTO alerts (text, next_try) VALUES (?, ?)", JSON.stringify(alert), now);
  }

  async #sendAlerts(): Promise<void> {
    const url = this.#alertUrl();
    if (!url) return;
    const now = Date.now();
    const due = this.#sql
      .exec<{ id: number; text: string; attempts: number }>("SELECT id, text, attempts FROM alerts WHERE next_try <= ? ORDER BY id", now)
      .toArray();
    for (const a of due) {
      // Claimed before sending, so an overlapping call doesn't send it too. Backs off to an hour.
      const wait = Math.min(MINUTE * 2 ** a.attempts, HOUR);
      this.#sql.exec("UPDATE alerts SET attempts = attempts + 1, next_try = ? WHERE id = ?", now + wait, a.id);
    }
    for (const a of due) {
      try {
        await sendAlert(url, savedAlert(a.text));
        this.ctx.storage.kv.delete("alertsFailing");
      } catch (e) {
        console.error(`Alert ${a.id}, attempt ${a.attempts + 1}:`, e);
        // Shown on the schedules page, the only other place we can reach the person.
        if (!this.ctx.storage.kv.get("alertsFailing")) this.ctx.storage.kv.put("alertsFailing", Date.now());
        if (a.attempts + 1 < ALERT_ATTEMPTS) continue;
      }
      this.#sql.exec("DELETE FROM alerts WHERE id = ?", a.id);
    }
  }

  /** Says, once, that a job here has worked. */
  #worked(): void {
    const repo = this.#repo();
    if (!repo || this.ctx.storage.kv.get("worked")) return;
    this.ctx.waitUntil(statsStub(this.env).worked(repo.id).then(
      () => this.ctx.storage.kv.put("worked", true),
      (e) => console.error("First success not counted:", e),
    ));
  }

  #count(what: keyof Usage): void {
    const usage = this.#usage();
    const day = (usage.days[today()] ??= { ...NO_USAGE });
    day[what]++;
    this.ctx.storage.kv.put("usage", usage);
  }

  /** Counts not yet reported. `next` is soon after midnight UTC, spread out so repositories don't all report at once. */
  #usage(): { next: number; days: Record<string, Usage> } {
    const saved = this.ctx.storage.kv.get<{ next: number; days: Record<string, Usage> }>("usage");
    return saved ?? { next: (Math.floor(Date.now() / DAY) + 1) * DAY + 5 * MINUTE + Math.floor(Math.random() * HOUR), days: {} };
  }

  async #reportUsage(): Promise<void> {
    const usage = this.ctx.storage.kv.get<{ next: number; days: Record<string, Usage> }>("usage");
    if (!usage || usage.next > Date.now()) return;
    const { [today()]: current, ...finished } = usage.days;
    // Taken off first. If the report fails we lose a count, which is better than counting it twice.
    this.ctx.storage.kv.delete("usage");
    if (current) this.ctx.storage.kv.put("usage", { ...this.#usage(), days: { [today()]: current } });
    const { n } = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM schedules").one();
    try {
      for (const [day, counts] of Object.entries(finished)) {
        await opsStub(this.env).report(day, n, counts);
        const repo = this.#repo();
        if (repo && counts.started) await statsStub(this.env).active(repo.id, day);
      }
    } catch (e) {
      console.error("Usage report not sent:", e);
    }
  }

  #arm(): void {
    if (this.#repo() && !this.ctx.storage.kv.get("installed")) this.ctx.storage.kv.put("installed", { next: Date.now() + DAY, missing: 0 });
    const { at } = this.#sql
      .exec<{ at: number | null }>(
        `SELECT MIN(at) AS at FROM (
          SELECT MIN(next_slot) AS at FROM schedules
          UNION ALL SELECT MIN(next_check) FROM runs WHERE state != 'done'
          UNION ALL SELECT MIN(next_try) FROM alerts
        )`,
      )
      .one();
    const times = [at, ...["usage", "installed"].map((k) => this.ctx.storage.kv.get<{ next: number }>(k)?.next)].filter((t) => typeof t === "number");
    if (times.length === 0) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(Math.min(...times));
  }

  #api(): GitHub {
    const repo = this.#repo();
    if (!repo) throw new GitHubError("The App isn't installed on this repository", false);
    return (this.#github ??= new GitHub(this.env, repo));
  }

  #repo = () => this.ctx.storage.kv.get<RepoRef>("repo");
  #alertUrl = () => this.ctx.storage.kv.get<string>("alerts");

  #setRepo(repo: RepoRef): void {
    if (this.#repo()?.name === repo.name) return;
    this.ctx.storage.kv.put("repo", repo);
    this.#github = undefined;
  }
}

/** Such as "31 Dec, 02:00 (Europe/London)". */
function when(ms: number, timezone: string): string {
  const time = new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: timezone });
  return `${time} (${timezone})`;
}
