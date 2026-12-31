import { asTyped } from "./ops";

const [GREEN, AMBER, RED] = [0x1f7a4a, 0xe0a100, 0xcc3117];
/**
 * What we tell customers. None of these emoji or titles are used in our own monitor messages (ops.ts),
 * so the two can share a channel. `says` finishes a sentence that starts with the job's name.
 */
const STYLE = {
  retrying: { emoji: "⏳", colour: AMBER, title: "Job hasn't started yet", says: "hasn't started yet" },
  missed: { emoji: "❌", colour: RED, title: "Job didn't start", says: "didn't start" },
  late: { emoji: "🐢", colour: GREEN, title: "Job started late", says: "started late" },
  queued: { emoji: "🚦", colour: AMBER, title: "Job is stuck in GitHub's queue", says: "is stuck in GitHub's queue" },
  failure: { emoji: "🔴", colour: RED, title: "Job failed", says: "failed" },
  // GitHub reports a job that goes over its timeout-minutes as cancelled, so we can't tell which it was.
  cancelled: { emoji: "⏹️", colour: AMBER, title: "Job was cancelled or ran out of time", says: "was cancelled or ran out of time" },
  timed_out: { emoji: "⌛", colour: RED, title: "Job timed out", says: "timed out" },
  lost: { emoji: "❓", colour: AMBER, title: "Job's result not found", says: "started, but its result can't be found on GitHub" },
  ended: { emoji: "⚠️", colour: AMBER, title: "Job didn't succeed", says: "didn't succeed" },
  test: { emoji: "🐊", colour: GREEN, title: "Job alerts will arrive here", says: "" },
};

/** A message to a customer's own channel. Everything except `kind` can hold other people's text. */
export interface Alert {
  kind: keyof typeof STYLE;
  /** The schedule's name. Only the test message has none. */
  job?: string;
  /** The repository's full name. */
  repo: string;
  /** When it happened (epoch ms). It can be delivered later. */
  at: number;
  /** Where the title goes when clicked. */
  link?: string;
  fields?: Record<string, string | number>;
}

/** The same words for the email that some people get instead of an alert. */
export const wording = (kind: Alert["kind"]): { title: string; says: string } => STYLE[kind];

/** Picks the alert for how a run ended. */
export function endedAs(result: string): Pick<Alert, "kind" | "fields"> {
  if (result === "failure" || result === "cancelled" || result === "timed_out" || result === "lost") return { kind: result };
  return { kind: "ended", fields: { Result: result.replaceAll("_", " ") } };
}

/** Says how to fix a refusal from GitHub, if the reason makes that obvious. */
export function fixFor(reason: string, { workflow, ref }: { workflow: string; ref: string }): string | undefined {
  if (/does not have 'workflow_dispatch' trigger/i.test(reason)) return `Add workflow_dispatch under "on" in ${workflow}`;
  if (/no ref found/i.test(reason)) return `Create the branch or tag ${clip(ref, 200)}, or choose another in Tockodile`;
  if (/disabled workflow/i.test(reason)) return "Turn the workflow back on in the repository's Actions tab";
  if (/required input .* not provided/i.test(reason)) return `Make the input optional in ${workflow}, or give it a default value`;
  if (/^GitHub said 404/.test(reason)) return `Check that ${workflow} still exists, and that Tockodile is still installed on the repository`;
  return undefined;
}

/** Says which service an incoming webhook URL belongs to, or null if it isn't one we send to. */
export function alertService(url: string): "Slack" | "Discord" | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // Only these hosts, so that nobody can make the Worker call an address of their choosing.
  if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
  if (u.hostname === "hooks.slack.com" && u.pathname.startsWith("/services/")) return "Slack";
  if (/^((canary|ptb)\.)?discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "Discord";
  return null;
}

/** Shortens text without leaving half an emoji at the end, which Discord and Slack could refuse. */
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : text);

/** Slack's three control characters. With these gone, text can't make a link or mention anyone. */
const slackText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A bad link would make Discord or Slack refuse the whole alert, so leave it out instead. */
const safeLink = (link = "") => (URL.canParse(link) && link.startsWith("https://") ? new URL(link).href.replaceAll("|", "%7C") : undefined);

/** Turns an alert into the body of a webhook request. A string is an alert saved before alerts had a style. */
export function alertBody(service: "Slack" | "Discord", alert: Alert | string): object {
  if (typeof alert === "string") {
    return service === "Discord" ? { content: clip(alert, 2000), allowed_mentions: { parse: [] } } : { text: slackText(alert) };
  }
  const { emoji, colour, title, says } = STYLE[alert.kind];
  const link = safeLink(alert.link);
  // Phones show this line in the notification, so it has to make sense by itself.
  const preview = alert.job ? `${clip(alert.job, 100)} ${says} (${clip(alert.repo, 200)})` : `Tockodile will send job alerts for ${clip(alert.repo, 200)} here`;
  const fields = Object.entries({ ...(alert.job && { Job: alert.job }), Repository: alert.repo, ...alert.fields }).map(([name, value]) => ({
    name,
    value: clip(String(value).replace(/\s+/g, " ").trim(), 300) || "—",
  }));
  const footer = "Tockodile job alert";

  if (service === "Discord") {
    return {
      content: asTyped(preview),
      allowed_mentions: { parse: [] },
      embeds: [{
        title: `${emoji} ${title}`,
        ...(link && { url: link }),
        color: colour,
        fields: fields.map(({ name, value }) => ({ name, value: asTyped(value), inline: value.length <= 40 })),
        footer: { text: footer },
        timestamp: new Date(alert.at).toISOString(),
      }],
    };
  }
  const plain = (text: string) => ({ type: "plain_text", text: slackText(text), emoji: false });
  const heading = link ? `<${slackText(link)}|${title}>` : title;
  const seconds = Math.floor(alert.at / 1000);
  return {
    // With blocks, Slack uses this only for notifications.
    text: slackText(preview),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `${emoji} *${heading}*`, verbatim: true } },
      // Two columns: names on the left, values on the right. Values are plain_text, which Slack doesn't format.
      // A section holds up to ten texts, so five pairs.
      ...chunk(fields, 5).map((some) => ({
        type: "section",
        fields: some.flatMap(({ name, value }) => [{ type: "mrkdwn", text: `*${name}*`, verbatim: true }, plain(value)]),
      })),
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `${footer} • <!date^${seconds}^{date_short_pretty} at {time}|${new Date(alert.at).toISOString()}>`, verbatim: true }],
      },
    ],
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  return items.length ? [items.slice(0, size), ...chunk(items.slice(size), size)] : [];
}

/** Reads an alert back from the database. Ones saved before alerts had a style are plain sentences. */
export function savedAlert(text: string): Alert | string {
  if (!text.startsWith("{")) return text;
  const alert = JSON.parse(text) as Alert;
  return STYLE[alert.kind] ? alert : { ...alert, kind: "ended" };
}

/** Posts a message to a Slack or Discord incoming webhook. Throws if it isn't accepted. */
export async function sendAlert(url: string, alert: Alert | string): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(alertBody(alertService(url) ?? "Slack", alert)),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Alert webhook returned ${res.status}`);
}
