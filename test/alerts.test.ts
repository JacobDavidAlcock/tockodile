import { expect, test } from "vitest";
import { type Alert, alertBody, endedAs, fixFor, savedAlert } from "../src/alerts";

type Text = { type: string; text: string; emoji?: boolean };
type Slack = { text: string; mrkdwn: boolean; blocks: { type: string; text?: Text; fields?: Text[]; elements?: Text[] }[] };
type Discord = {
  content: string;
  allowed_mentions: object;
  embeds: { title: string; url?: string; description?: string; color: number; fields: { name: string; value: string; inline: boolean }[]; footer: { text: string }; timestamp: string }[];
};
const slack = (alert: Alert | string) => alertBody("Slack", alert) as Slack;
const discord = (alert: Alert | string) => alertBody("Discord", alert) as Discord;

const RUN = "https://github.com/octo/app/actions/runs/77";
const PAGE = "https://github.com/octo/app/actions/workflows/nightly.yml";
const at = Date.UTC(2026, 0, 5, 2, 1);
const job = { job: "nightly", repo: "octo/app", at };
const Due = "5 Jan, 02:00 (UTC)";

const cases: [Alert, title: string, preview: string][] = [
  [{ ...job, kind: "retrying", link: PAGE, fields: { Due, Reason: "GitHub said 502", "Tries so far": 4, "Still retrying": "Yes" } }, "⏳ Job hasn't started yet", "nightly hasn't started yet (octo/app)"],
  [{ ...job, kind: "missed", link: PAGE, fields: { Due, Reason: "GitHub said 502", Tries: 10, "Still retrying": "No" } }, "❌ Job didn't start", "nightly didn't start (octo/app)"],
  [{ ...job, kind: "late", link: RUN, fields: { Due, Started: "5 Jan, 02:08 (UTC)" } }, "🐢 Job started late", "nightly started late (octo/app)"],
  [{ ...job, kind: "queued", link: RUN, fields: { Due } }, "🚦 Job is stuck in GitHub's queue", "nightly is stuck in GitHub's queue (octo/app)"],
  [{ ...job, link: RUN, ...endedAs("failure") }, "🔴 Job failed", "nightly failed (octo/app)"],
  [{ ...job, link: RUN, ...endedAs("cancelled") }, "⏹️ Job was cancelled or ran out of time", "nightly was cancelled or ran out of time (octo/app)"],
  [{ ...job, link: RUN, ...endedAs("timed_out") }, "⌛ Job timed out", "nightly timed out (octo/app)"],
  [{ ...job, link: RUN, ...endedAs("lost") }, "❓ Job's result not found", "nightly started, but its result can't be found on GitHub (octo/app)"],
  [{ ...job, link: RUN, ...endedAs("startup_failure") }, "⚠️ Job didn't succeed", "nightly didn't succeed (octo/app)"],
  [{ kind: "test", repo: "octo/app", at }, "🐊 Job alerts will arrive here", "Tockodile will send job alerts for octo/app here"],
];

test.each(cases)("$kind looks right in Discord", (alert, title, preview) => {
  const { content, allowed_mentions, embeds: [embed] } = discord(alert);
  expect(content).toBe(preview.replace(/[()]/g, "\\$&"));
  expect(allowed_mentions).toEqual({ parse: [] });
  expect(embed).toMatchObject({ title, footer: { text: "Tockodile job alert" }, timestamp: "2026-01-05T02:01:00.000Z" });
  expect(embed!.url).toBe(alert.link);
  expect(embed).not.toHaveProperty("description");
  const expected = { ...(alert.job && { Job: alert.job }), Repository: alert.repo, ...alert.fields };
  expect(embed!.fields.map((f) => [f.name, f.value.replaceAll("\\", "")])).toEqual(Object.entries(expected).map(([k, v]) => [k, String(v)]));
});

test.each(cases)("$kind looks right in Slack", (alert, title, preview) => {
  const { text, blocks } = slack(alert);
  expect(text).toBe(preview);
  const [emoji, ...words] = title.split(" ");
  expect(blocks[0]!.text!.text).toBe(alert.link ? `${emoji} *<${alert.link}|${words.join(" ")}>*` : `${emoji} *${words.join(" ")}*`);
  const cells = blocks.flatMap((b) => b.fields ?? []);
  const expected = { ...(alert.job && { Job: alert.job }), Repository: alert.repo, ...alert.fields };
  expect(cells.map((c) => c.text)).toEqual(Object.entries(expected).flatMap(([k, v]) => [`*${k}*`, String(v)]));
  expect(blocks.at(-1)!.elements![0]!.text).toMatch(/^Tockodile job alert • <!date\^1767578460\^/);
});

const nasty = "<!channel> <@U1> @everyone <https://evil.example|x> [x](https://evil.example) *b* & `c`";
const attack: Alert = { kind: "missed", job: nasty, repo: nasty, at, link: PAGE, fields: { Reason: nasty } };

test("other people's text can't mention, link or format anything in Slack", () => {
  const { text, mrkdwn, blocks } = slack(attack);
  expect(mrkdwn).toBe(false);
  expect(text).not.toMatch(/[<>]/);
  const values = blocks.flatMap((b) => b.fields ?? []).filter((_, i) => i % 2);
  expect(values).toHaveLength(3);
  for (const v of values) {
    expect(v).toMatchObject({ type: "plain_text", emoji: false });
    expect(v.text).toBe("&lt;!channel&gt; &lt;@U1&gt; @everyone &lt;https://evil.example|x&gt; [x](https://evil.example) *b* &amp; `c`");
  }
});

test("other people's text can't mention, link or format anything in Discord", () => {
  const { content, allowed_mentions, embeds: [embed] } = discord(attack);
  expect(allowed_mentions).toEqual({ parse: [] });
  for (const shown of [content, ...embed!.fields.map((f) => f.value)]) {
    expect(shown).not.toMatch(/(?<!\\)[<>*`[\]()]/);
    expect(shown).not.toContain("https://");
  }
});

test("keeps within Slack's and Discord's limits", () => {
  const long = "*😀".repeat(2000);
  const alert: Alert = { kind: "missed", job: long, repo: long, at, link: PAGE, fields: Object.fromEntries("abcdefg".split("").map((k) => [k, long])) };
  const { content, embeds: [embed] } = discord(alert);
  expect(content.length).toBeLessThanOrEqual(2000);
  for (const f of embed!.fields) expect(f.value.length).toBeLessThanOrEqual(1024);
  expect(JSON.stringify(embed).length).toBeLessThan(6000);
  for (const b of slack(alert).blocks) {
    expect(b.fields?.length ?? 0).toBeLessThanOrEqual(10);
    for (const f of b.fields ?? []) expect(f.text.length).toBeLessThanOrEqual(2000);
  }
  // Half an emoji would be sent as \\ud83d by itself.
  expect(JSON.stringify([alertBody("Slack", alert), alertBody("Discord", alert)])).not.toMatch(/\\ud[89ab]/);
});

test("empty values and bad links don't stop an alert", () => {
  const alert: Alert = { ...job, kind: "failure", link: "javascript:alert(1)", fields: { Reason: " " } };
  expect(discord(alert).embeds[0]).not.toHaveProperty("url");
  expect(discord(alert).embeds[0]!.fields.at(-1)!.value).toBe("—");
  expect(slack(alert).blocks[0]!.text!.text).toBe("🔴 *Job failed*");
});

test("says how to fix the obvious problems, and nothing about the rest", () => {
  const run = { workflow: "nightly.yml", ref: "dev" };
  expect(fixFor("GitHub said 422: Workflow does not have 'workflow_dispatch' trigger", run)).toBe('Add workflow_dispatch under "on" in nightly.yml');
  expect(fixFor("GitHub said 422: No ref found for: dev", run)).toBe("Create the branch or tag dev, or choose another in Tockodile");
  expect(fixFor("GitHub said 422: Cannot trigger a 'workflow_dispatch' on a disabled workflow", run)).toBe("Turn the workflow back on in the repository's Actions tab");
  expect(fixFor("GitHub said 422: Required input 'target' not provided", run)).toBe("Make the input optional in nightly.yml, or give it a default value");
  expect(fixFor("GitHub said 404: Not Found", run)).toBe("Check that nightly.yml still exists, and that Tockodile is still installed on the repository");
  expect(fixFor("GitHub said 502", run)).toBeUndefined();
});

test("reads alerts back from the database, old and new", () => {
  const old = "nightly didn't start at 02:00. GitHub said 422: <!channel>. Tried once. Not retrying. https://github.com/octo/app";
  expect(savedAlert(old)).toBe(old);
  expect(discord(old)).toEqual({ content: old, allowed_mentions: { parse: [] } });
  expect(slack(old)).toEqual({ text: old.replace("<!channel>", "&lt;!channel&gt;") });
  const alert = cases[0]![0];
  expect(savedAlert(JSON.stringify(alert))).toEqual(alert);
  expect(savedAlert(JSON.stringify({ ...alert, kind: "from-a-newer-version" }))).toMatchObject({ kind: "ended", job: "nightly" });
});
