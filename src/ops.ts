import { DurableObject } from "cloudflare:workers";
import { nextSlot } from "./cron";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Keeps us far below Discord's limit, and the channel readable, if everything breaks at once. */
const MAX_PER_HOUR = 30;
const [GREEN, BLUE, PURPLE, AMBER, RED] = [0x1f7a4a, 0x2b5fa8, 0x6b4fa8, 0xe0a100, 0xcc3117];
/** An emoji for each kind, amber for things to notice and red for faults. */
const STYLE = {
  installed: { emoji: "🎉", colour: GREEN },
  uninstalled: { emoji: "👋", colour: AMBER },
  marketplace: { emoji: "🛒", colour: BLUE },
  schedule: { emoji: "⏰", colour: BLUE },
  proposed: { emoji: "🤖", colour: PURPLE },
  approved: { emoji: "✅", colour: GREEN },
  rejected: { emoji: "🚫", colour: AMBER },
  revoked: { emoji: "🔑", colour: BLUE },
  heard: { emoji: "👂", colour: BLUE },
  email: { emoji: "📭", colour: AMBER },
  outage: { emoji: "🚨", colour: RED },
  error: { emoji: "💥", colour: RED },
  usage: { emoji: "📊", colour: BLUE },
  missed: { emoji: "📊", colour: AMBER },
  funnel: { emoji: "🐾", colour: PURPLE },
};

/**
 * Each share has its own hourly limit. Customers cause most messages, so without this one busy customer could
 * use up the limit and hide an outage. Answers to "Where did you hear about us?" aren't stored, so they have their own too.
 */
const SHARES: Partial<Record<keyof typeof STYLE, string>> = { heard: "heard", outage: "ours", error: "ours", email: "ours", funnel: "ours" };

/** Something to tell ourselves, worded for someone who doesn't know the code. */
export interface OpsEvent {
  kind: keyof typeof STYLE;
  title: string;
  /** Values can be other people's text. They're shown as typed. */
  fields?: Record<string, string | number>;
  /** Where the title goes when clicked. */
  link?: string;
  /** Small print under the message. */
  note?: string;
  /** Events with the same key are sent at most once an hour. */
  key?: string;
}

/** What one repository did in a day. */
export interface Usage {
  started: number;
  succeeded: number;
  failed: number;
  missed: number;
}
export const NO_USAGE: Usage = { started: 0, succeeded: 0, failed: 0, missed: 0 };

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Posts to our own monitoring channel. Never throws: watching the service mustn't break it. */
export async function tell(env: Env, event: OpsEvent): Promise<void> {
  try {
    await opsStub(env).notify(event);
  } catch (e) {
    console.error("Ops event not sent:", event.title, e);
  }
}

/** Reports an unexpected error, with anything that looks like a secret taken out. */
export function tellError(env: Env, where: string, error: unknown): Promise<void> {
  console.error(where, error);
  const e = error instanceof Error ? error : new Error(String(error));
  const message = scrub(`${e.name}: ${e.message}`);
  return tell(env, {
    kind: "error",
    title: "Something broke in Tockodile",
    fields: { "What went wrong": message, Where: where },
    note: "If the same error happens again, you'll hear about it at most once an hour.",
    key: `error:${where}:${message.replace(/\d+/g, "0")}`,
  });
}

export const accountLink = (login: string) => `https://github.com/${encodeURIComponent(login)}`;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Puts the common cron expressions into words. Leaves the rest as they are. */
export function describeCron(cron: string): string {
  const [minute = "", hour = "", date, month, day = ""] = cron.trim().split(/\s+/);
  const other = `Cron: ${cron}`;
  if (date !== "*" || month !== "*") return other;
  const every = minute.match(/^\*\/(\d+)$/)?.[1];
  // Other steps start again each hour, so "every 25 minutes" would be wrong.
  if (every && hour === "*" && day === "*") return 60 % Number(every) === 0 && Number(every) > 1 && Number(every) < 60 ? `Every ${every} minutes` : other;
  if (!/^\d+$/.test(minute)) return other;
  if (hour === "*" && day === "*") return Number(minute) ? `Every hour, at ${Number(minute)} minutes past` : "Every hour, on the hour";
  if (!/^\d+$/.test(hour)) return other;
  const days = day === "*" ? "Every day" : day === "1-5" ? "Monday to Friday" : /^[0-7]$/.test(day) ? `Every ${DAYS[Number(day)]}` : null;
  return days ? `${days} at ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}` : other;
}

function usageEvent(day: string, repos: number, schedules: number, u: Usage): OpsEvent {
  const date = new Date(day).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return {
    kind: u.missed ? "missed" : "usage",
    title: `Daily totals for ${date}`,
    fields: {
      "Repositories using it": repos,
      "Their schedules": schedules,
      "Jobs started": u.started,
      Succeeded: u.succeeded,
      "Failed or cancelled": u.failed,
      "Never started": u.missed,
    },
  };
}

/** Stops other people's text from making links, lists or other formatting in Discord. */
export const asTyped = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[\\*_~|`<>[\]()]/g, "\\$&").replace(/:(?=\/\/)/g, "\\:").replace(/^[-#]/, "\\$&");

/** Turns an event into a Discord message. */
export function format({ kind, title, fields = {}, link, note }: OpsEvent) {
  const { emoji, colour } = STYLE[kind];
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `${emoji} ${title}`,
      ...(link && { url: link }),
      color: colour,
      fields: Object.entries(fields).map(([name, value]) => {
        const shown = typeof value === "number" ? value.toLocaleString("en-GB") : value.slice(0, 500);
        return { name, value: asTyped(shown) || "—", inline: shown.length <= 40 };
      }),
      ...(note && { footer: { text: note } }),
      timestamp: new Date().toISOString(),
    }],
  };
}

export const opsStub = (env: Env) => env.OPS.get(env.OPS.idFromName("ops"), { locationHint: "enam" });

export function scrub(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [secret]")
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(?=\w*\d)(?=\w*[a-z])[\w-]{20,}\b/gi, "[token]")
    .slice(0, 500);
}

/** One object for the whole service: sends events to Discord and adds up daily totals. */
export class Ops extends DurableObject<Env> {
  /** For the health check. */
  ping(): boolean {
    return true;
  }

  #sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT PRIMARY KEY, repos INTEGER NOT NULL, schedules INTEGER NOT NULL, started INTEGER NOT NULL,
        succeeded INTEGER NOT NULL, failed INTEGER NOT NULL, missed INTEGER NOT NULL
      );
    `);
  }

  async notify(event: OpsEvent): Promise<void> {
    const now = Date.now();
    this.#sql.exec("DELETE FROM sent WHERE at <= ?", now - HOUR);
    const share = `${SHARES[event.kind] ?? "customers"}:`;
    const key = share + (event.key ?? crypto.randomUUID());
    if (this.#sql.exec("SELECT 1 FROM sent WHERE key = ?", key).toArray().length) return;
    const { n } = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sent WHERE substr(key, 1, ?) = ?", share.length, share).one();
    if (n >= MAX_PER_HOUR) return;
    this.#sql.exec("INSERT INTO sent (key, at) VALUES (?, ?)", key, now);
    const last = n === MAX_PER_HOUR - 1;
    await this.#post(last ? { ...event, note: `That's ${MAX_PER_HOUR} messages of this sort in an hour, which is the limit. More are dropped until it eases off.` } : event);
  }

  /** Adds one repository's totals for a finished day. */
  report(day: string, schedules: number, u: Usage): void {
    this.#sql.exec(
      `INSERT INTO usage VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (day) DO UPDATE SET repos = repos + 1,
        schedules = schedules + ?2, started = started + ?3, succeeded = succeeded + ?4, failed = failed + ?5, missed = missed + ?6`,
      day, schedules, u.started, u.succeeded, u.failed, u.missed,
    );
    // Totals arrive soon after midnight UTC, so nine o'clock has them all.
    void this.ctx.storage.setAlarm(nextSlot("0 9 * * *", "Europe/London", Date.now()));
  }

  override async alarm(): Promise<void> {
    type Row = { day: string; repos: number; schedules: number; started: number; succeeded: number; failed: number; missed: number };
    for (const { day, repos, schedules, ...usage } of this.#sql.exec<Row>("SELECT * FROM usage WHERE day < ? ORDER BY day", today()).toArray()) {
      await this.#post(usageEvent(day, repos, schedules, usage));
      this.#sql.exec("DELETE FROM usage WHERE day = ?", day);
    }
  }

  async #post(event: OpsEvent): Promise<void> {
    const url = this.env.OPS_WEBHOOK_URL;
    if (!url) return;
    const post = async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(format(event)),
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      return res;
    };
    let res = await post();
    if (res.status === 429) {
      // Discord takes only a few messages every couple of seconds, and says how long to wait.
      const seconds = Math.min(Number(res.headers.get("retry-after")) || 1, 5);
      await new Promise((done) => setTimeout(done, seconds * 1000));
      res = await post();
    }
    if (!res.ok) throw new Error(`Ops webhook returned ${res.status}`);
  }
}
