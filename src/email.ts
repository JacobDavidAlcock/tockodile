import { type Alert, wording } from "./alerts";
import { scrub } from "./ops";

/** Where links and pictures in emails point. Emails are sent from an alarm, so there's no request to take it from. */
export const SITE = "https://tockodile.com";
const FROM = "Tockodile <hello@tockodile.com>";
const REPLY_TO = "hello@tockodile.com";
/** How many emails about problems one repository can cause. The email says so in words. */
export const LIMITS = { perDay: 1, per30Days: 5 };

const [SWAMP, LIME, CREAM, INK, PALE] = ["#0F3B2C", "#A9DC4F", "#FBF6E6", "#0D2A20", "#CFE3C0"];
/** Single quotes, because these go inside style="". */
const DISPLAY = "Paytone,'Arial Black',Arial,sans-serif";
const BODY = "Figtree,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";

/** The parts of a Resend request that differ between emails. */
export interface Email {
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

/** What's needed to describe a problem. Everything except `kind` can hold other people's text. */
export type Problem = Pick<Alert, "kind" | "job" | "repo" | "link" | "fields">;

/** Makes text safe between tags and inside quoted attributes. Apostrophes are curly, as on the website. */
const esc = (text: string) =>
  text.replace(/(?<=\p{L})'(?=\p{L})/gu, "’").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** One line, with no control or invisible characters, which could fake a header or reorder the text. */
function clean(text: string | number, max: number): string {
  const line = String(text).replace(/[\p{C}\s]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : line;
}

const gitHubLink = (link = "") => (URL.canParse(link) && link.startsWith("https://github.com/") ? new URL(link).href : "https://github.com");

/** Sent once, the first time someone signs in. */
export function welcomeEmail(): Email {
  const title = "Let's get your jobs starting on time";
  const lead = "You're signed in. Tockodile starts your GitHub Actions workflows at the minute you set.";
  const steps = [
    ["Choose your repositories", "Tockodile can only start jobs in the ones you pick. It asks for access to Actions, not to your files."],
    ["Add a job", "Pick the workflow, and when it should start. The page shows the change your workflow file needs."],
    ["Add Slack or Discord alerts", "We'll message you if a job doesn't start or fails. If it works, you hear nothing."],
  ] as const;
  const why = "You got this because you signed in to Tockodile with GitHub. We only send it once.";
  return {
    subject: "Welcome to Tockodile",
    html: page({
      preview: "Three steps to your first job.",
      title,
      lead: esc(lead),
      button: ["Set up a job", `${SITE}/app`],
      panel: steps.map(([name, text], i) => heading(`${i + 1}. ${name}`, i ? 22 : 0) + para(esc(text), 4)).join(""),
      footer: [esc(why)],
    }),
    text: [
      title,
      lead,
      `Set up a job: ${SITE}/app`,
      ...steps.map(([name, text], i) => `${i + 1}. ${name}\n${text}`),
      why,
      PLAIN_FOOTER,
    ].join("\n\n"),
  };
}

/** Sent when a job didn't start or failed, and its repository has no Slack or Discord webhook. */
export function problemEmail({ kind, job: name = "A job", repo: fullName, link: to, fields = {} }: Problem, stopLink: string): Email {
  const { title, says } = wording(kind);
  const job = clean(name, 100);
  const repo = clean(fullName, 200);
  const link = gitHubLink(to);
  const { Reason: reason, Result: result, "How to fix it": fix, Due: due } = fields;
  const rows = Object.entries({
    Job: job,
    Repository: repo,
    ...(due && { Due: clean(due, 100) }),
    // GitHub's words, so links, addresses and anything like a key come out.
    ...(reason && { Reason: clean(scrub(String(reason)), 300) }),
    ...(result && { Result: clean(result, 100) }),
    "What to do": fix ? clean(fix, 400) : whatToDo(kind),
  });
  const lead = `${job} ${says}. ${kind === "missed" ? "Tockodile has stopped trying this time, but the job is still scheduled." : "The job is still scheduled."}`;
  const button = link.includes("/actions/runs/") ? "Open the run on GitHub" : "Open the workflow on GitHub";
  const offer = "This repository has nowhere to send alerts, so we emailed you. Add a Slack or Discord webhook, and we'll message you there about every problem.";
  const limit = `For each repository, we send at most one of these a day and ${LIMITS.per30Days} in 30 days. There may be problems we don't email you about.`;
  const why = "You got this because you were the last person to save a job in this repository.";
  return {
    subject: `${job} ${says} (${repo})`,
    html: page({
      preview: `${job} in ${repo}`,
      title,
      lead: esc(lead),
      button: [button, link],
      panel: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows
        .map(([name, value]) => `<tr><td style="padding:0 0 14px"><p class="ink" style="margin:0;font:700 14px/1.4 ${BODY};color:#47604F">${name}</p><p class="ink" style="margin:1px 0 0;font:400 17px/1.5 ${BODY};color:${INK};${WRAP}">${esc(value)}</p></td></tr>`)
        .join("")}</table>
<div class="rule" style="margin:4px 0 20px;border-top:2px solid #D9DFC8;font-size:0;line-height:0">&nbsp;</div>
${heading("Hear about every problem", 0)}${para(esc(offer), 4)}${para(`<a class="link" href="${SITE}/app" style="color:#17633D;font-weight:700">Add alerts</a>`, 10)}`,
      footer: [esc(why), esc(limit), `<a href="${esc(stopLink)}" style="color:#FFFFFF;font-weight:700">Stop these emails</a>`],
    }),
    text: [
      title,
      lead,
      rows.map(([name, value]) => `${name}: ${value}`).join("\n"),
      `${button}: ${link}`,
      `${offer}\nAdd alerts: ${SITE}/app`,
      `${why} ${limit}`,
      `Stop these emails: ${stopLink}`,
      PLAIN_FOOTER,
    ].join("\n\n"),
    // Mail apps can then show their own unsubscribe button, which posts to the link (RFC 8058).
    headers: { "List-Unsubscribe": `<${stopLink}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

function whatToDo(kind: Alert["kind"]): string {
  if (kind === "missed") return "If GitHub was having trouble, there's nothing to change. If it happens again, check the workflow on GitHub";
  if (kind === "cancelled") return "If nobody cancelled it, it ran for longer than its timeout-minutes. Open the run to see where the time went";
  if (kind === "timed_out") return "Open the run to see which step took too long";
  return "Open the run to see which step went wrong";
}

const PLAIN_FOOTER = `Questions? Reply to this email.\nPrivacy: ${SITE}/privacy\nTockodile isn't made by GitHub.`;
/** Job names can be 100 characters with no spaces. */
const WRAP = "word-break:break-word;overflow-wrap:anywhere";
const heading = (text: string, top: number) => `<h2 class="ink" style="margin:${top}px 0 0;font:800 19px/1.3 ${DISPLAY};color:${INK}">${esc(text)}</h2>`;
const para = (html: string, top: number) => `<p class="ink" style="margin:${top}px 0 0;font:400 17px/1.5 ${BODY};color:${INK}">${html}</p>`;

/**
 * The shared layout. It uses tables and inline styles, because many mail apps ignore anything else. The <style>
 * block only adds fonts, phone sizes and dark mode. `lead`, `panel` and `footer` are HTML, so escape what goes in them.
 */
function page({ preview, title, lead, button: [label, href], panel, footer }: {
  preview: string; title: string; lead: string; button: [string, string]; panel: string; footer: string[];
}): string {
  const small = (html: string) => `<p style="margin:0 0 10px;font:400 14px/1.5 ${BODY};color:${PALE}">${html}</p>`;
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(title)}</title>
<style>
@font-face{font-family:Paytone;src:url(${SITE}/fonts/paytone-one-latin.woff2) format("woff2");font-weight:400 900}
@font-face{font-family:Figtree;src:url(${SITE}/fonts/figtree-latin-var.woff2) format("woff2");font-weight:300 900}
:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (max-width:480px){.side{padding-left:20px!important;padding-right:20px!important}.title{font-size:32px!important}}
@media (prefers-color-scheme:dark){.panel{background:#175841!important}.panel .ink{color:#FFFFFF!important}.panel .link{color:${LIME}!important}.panel .rule{border-color:#2B7257!important}}
</style>
</head>
<body style="margin:0;padding:0;background:${SWAMP};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;color:${SWAMP}">${esc(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${SWAMP}" style="background:${SWAMP}"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;text-align:left">
<tr><td class="side" style="padding:28px 32px 0"><a href="${SITE}" style="color:#FFFFFF;text-decoration:none"><img src="${SITE}/email-logo.png" width="180" height="36" alt="Tockodile" style="display:block;border:0;font:800 24px/36px ${DISPLAY};color:#FFFFFF"></a></td></tr>
<tr><td class="side" style="padding:30px 32px 32px">
<h1 class="title" style="margin:0;font:800 38px/1.08 ${DISPLAY};letter-spacing:-.012em;color:#FFFFFF">${esc(title)}</h1>
<p style="margin:14px 0 24px;font:400 18px/1.5 ${BODY};color:#FFFFFF;${WRAP}">${lead}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${LIME}" style="background:${LIME};border-radius:14px"><a href="${esc(href)}" style="display:inline-block;padding:15px 26px;font:700 18px/1.4 ${BODY};color:${INK};text-decoration:none;border-radius:14px">${esc(label)}</a></td></tr></table>
</td></tr>
<tr><td class="panel side" bgcolor="${CREAM}" style="padding:28px 32px 30px;background:${CREAM};border-radius:18px">
${panel}
</td></tr>
<tr><td class="side" style="padding:26px 32px 28px">
${footer.map(small).join("\n")}
${small(`Questions? Reply to this email. <a href="${SITE}/privacy" style="color:${PALE}">Privacy</a>`)}
${small("Tockodile isn’t made by GitHub.")}
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;
}

/** Why Resend didn't take an email. `retryable` says whether the same request could work later. */
export class EmailError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/** Sends through Resend. The same `key` within 24 hours never sends a second email. */
export async function sendEmail(env: Env, to: string, email: Email, key: string): Promise<void> {
  let res: Response;
  let text: string;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": key, "user-agent": "tockodile" },
      body: JSON.stringify({ from: FROM, to: [to], reply_to: REPLY_TO, ...email }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    text = await res.text();
  } catch {
    throw new EmailError("Resend didn't respond", true);
  }
  if (res.ok) return;
  let name = "";
  try {
    name = String((JSON.parse(text) as { name?: unknown }).name ?? "").replace(/[^a-z_]/g, "").slice(0, 60);
  } catch {
    // Outage pages aren't JSON. The status code is enough.
  }
  // An earlier try got through, and our wording has changed since.
  if (name === "invalid_idempotent_request") return;
  // Only the error's name: its message can include the person's address.
  throw new EmailError(
    `Resend said ${res.status}${name && `: ${name}`}`,
    !name.includes("quota") && (res.status === 429 || res.status === 409 || res.status >= 500),
  );
}
