# How Tockodile works

This page explains the design, for people who want to change Tockodile, host it or check what it does.

## One Worker, and one object for each repository

Tockodile is one Cloudflare Worker, which is code that runs on Cloudflare's network. Each GitHub repository gets its own Durable Object. A Durable Object is a small program with its own database and alarm clock.

When the alarm goes off, the object starts the workflow through GitHub's API. GitHub reports the result by webhook.

A few objects serve the whole site or one task:

| Object | What it holds | Code |
|---|---|---|
| `Repo` | One repository's jobs, history, alerts and agent keys | `src/repo.ts` |
| `Setup` | One setup that an AI agent has proposed | `src/setup.ts` |
| `Mail` | The email addresses Tockodile keeps, with GitHub user IDs | `src/mail.ts` |
| `Stats` | Usage figures | `src/stats.ts` |
| `Ops` | Messages to the monitoring channel, and daily totals | `src/ops.ts` |

## What happens when something goes wrong

- **If GitHub is down,** Tockodile tries ten times in about half an hour. It alerts you after the fourth failed try.
- **If a reply from GitHub is lost,** Tockodile looks for the run before it tries again. This way, the job doesn't start twice.
- **If a run is still queued after 10 minutes,** Tockodile alerts you.
- **If a run fails, is cancelled or times out,** Tockodile alerts you.
- **If your Slack or Discord webhook stops accepting messages,** the dashboard shows a warning.

If the repository has no webhook, Tockodile emails someone when a job doesn't start or doesn't succeed. The email goes to the last person who saved a job there, if they can still write to the repository. Approving an agent's setup counts as saving a job. Changes made with an agent key don't.

Each repository can cause one of these emails a day, and five in 30 days. Every one has a link that stops them without signing in.

## Who can do what

People sign in with GitHub. The session is an encrypted cookie that lasts up to 8 hours, so there are no user accounts to store. Signing out also cancels the person's GitHub token.

On every request about a repository, Tockodile checks with GitHub that the person can write to it.

**Run now** starts a job once. It doesn't change the next start or send alerts.

## How an AI agent sets up a job

An agent can do the setup, but a person approves it. Nothing is scheduled until then.

1. The agent sends the schedules to `POST /api/setups`, or uses the MCP server at `/mcp`. It doesn't sign in. It gets a link, a short code and a token to check on the setup.
2. The person opens the link, signs in, compares the code and approves.
3. The agent collects a key, once. The key can list, set and delete schedules in that repository. It can't show the webhook URL, change where alerts go or make more keys.

When a person approves or rejects a setup, its schedules and webhook URL are removed from the `Setup` object. The outcome stays until 24 hours after the agent proposed it. Then the object deletes itself.

Tockodile stores a hash of each key, not the key itself. A key stops working if the person who approved it can no longer write to the repository. Tockodile trusts GitHub's answer about that for up to 5 minutes. Anyone who can write to the repository can revoke its keys at `/app`.

## What's deleted, and when

If you uninstall the App from a repository, Tockodile deletes its schedules, history, webhook, agent keys and the email address it kept. GitHub normally tells Tockodile when that happens. In case it doesn't, Tockodile checks each repository once a day. It deletes the data after three checks in a row find the App gone.

## What's counted

If a monitoring channel is set up, Tockodile posts totals for the last 28 days to it every Monday at 09:00 London time. They show page views, sign-ins, how far people got with setup, and which sites they came from.

- **Page views** are counted by the Worker, without a script or cookie. Only the page, the day and the site that linked to it are kept.
- **Setup steps** are kept as dates against a GitHub user ID. They're deleted if the person takes back Tockodile's access, or a year after they last sign in.

If a browser sends Global Privacy Control, a signal that asks sites not to share or sell data, that person is left out of the setup steps.
