<p align="center">
  <a href="https://tockodile.com"><picture><source media="(prefers-color-scheme: dark)" srcset="brand/logo-on-dark.svg"><img src="brand/logo-on-light.svg" width="340" alt="Tockodile"></picture></a>
</p>

<h3 align="center">Starts scheduled GitHub Actions on time, and tells you if one doesn't run.</h3>

GitHub's own schedule can start hours late, or skip a run. Tockodile is a GitHub App that starts each workflow at the minute you set. Your jobs still run in GitHub Actions.

- **Use ours:** [sign in at tockodile.com](https://tockodile.com/start). It's free at the moment. Charging for repositories in a GitHub organisation is planned, and your own projects stay free.
- **Let an AI agent set it up:** see [tockodile-agents](https://github.com/JacobDavidAlcock/tockodile-agents).
- **Run it yourself:** [host your own copy](#host-your-own-copy) on Cloudflare.

## What it can access

You choose the repositories. Tockodile asks for two permissions:

| Permission | What Tockodile does with it |
|---|---|
| **Actions**, read and write | Looks up workflows, starts them and checks how their runs went |
| **Email addresses**, read-only | Sends one welcome email, and tells you about problems if you have no Slack or Discord webhook |

It has no permission to open the files in your repository. But GitHub's Actions permission covers more than Tockodile uses. It also lets an app cancel, delete and approve runs, turn workflows off, and download logs and artifacts, which can include code. GitHub doesn't offer a smaller permission for starting workflows.

To check what Tockodile does, read [`src/github.ts`](src/github.ts), which makes the calls that start and check jobs. The calls made while you're signed in are in [`src/session.ts`](src/session.ts), [`src/shared.ts`](src/shared.ts) and [`src/index.ts`](src/index.ts). Reading the code can't prove what runs on tockodile.com. If that matters to you, host your own copy.

## How it works

Tockodile is one Cloudflare Worker. Each GitHub repository gets a Durable Object, which is a small stateful object with its own database and alarm clock. When the alarm goes off, the object starts the workflow through GitHub's API. GitHub reports the result by webhook.

- If GitHub is down, Tockodile retries for about half an hour. It alerts you after the fourth failed attempt.
- If a reply from GitHub is lost, Tockodile looks for the run before it tries again, so the job doesn't start twice.
- If a run is still queued after 10 minutes, Tockodile alerts you.
- If a run fails, is cancelled or times out, Tockodile alerts you.
- If a job doesn't start or fails and the repository has no Slack or Discord webhook, Tockodile emails the last person who saved a job there. It sends at most one a day for each repository, and 5 in 30 days.
- If your Slack or Discord webhook stops accepting messages, the page shows a warning.

People sign in with GitHub to manage their jobs at `/app`. A job is one schedule. **Run now** starts a job once, without changing its next start or sending alerts. Each repository can have its own Slack or Discord webhook for alerts. Tockodile checks with GitHub on every request that the person can write to the repository. Signing out also cancels their GitHub token.

There are no user accounts to store. The session is an encrypted cookie that lasts up to 8 hours. One Durable Object, `Mail`, holds the few email addresses that Tockodile keeps, with GitHub user IDs.

## Host your own copy

You need Node.js and a Cloudflare account. Replace `YOUR_ADDRESS` below with the address you'll deploy to, such as `tockodile.YOUR_SUBDOMAIN.workers.dev`.

1. Install the dependencies and log in to Cloudflare:

   ```sh
   npm install
   npx wrangler login
   ```

2. [Create a GitHub App](https://github.com/settings/apps/new) with these settings:

   | Setting | Value |
   |---|---|
   | Callback URL | `https://YOUR_ADDRESS/auth/callback` |
   | Setup URL | `https://YOUR_ADDRESS/app`, with **Redirect on update** ticked |
   | Webhook URL | `https://YOUR_ADDRESS/github/webhook` |
   | Webhook secret | The output of `openssl rand -hex 32` |
   | Repository permissions | **Actions**: Read and write |
   | Account permissions | **Email addresses**: Read-only |
   | Subscribe to events | **Workflow run** |
   | Where can this App be installed? | **Any account**, if other people will use it |

   Leave **Request user authorization (OAuth) during installation** unticked. It turns off the Setup URL.

3. In `wrangler.jsonc`, set these values from the App's settings page:

   | Variable | Value |
   |---|---|
   | `GITHUB_APP_ID` | The App ID |
   | `GITHUB_CLIENT_ID` | The Client ID, which is different from the App ID |
   | `GITHUB_APP_SLUG` | The last part of the App's public URL, `github.com/apps/YOUR_SLUG` |

4. On the same page, generate a private key and a client secret. Then store the secrets. For `SESSION_SECRET`, use a new output of `openssl rand -hex 32`. `OPS_WEBHOOK_URL` is a Discord webhook for your own monitoring channel. It receives sign-ups, uninstalls, GitHub Marketplace plan changes, new schedules, agent setups, where people heard about Tockodile, errors and a daily usage summary. `MARKETPLACE_WEBHOOK_SECRET` is another new output of `openssl rand -hex 32`. If you list the App on GitHub Marketplace, enter the same value on the listing's **Webhook** page, with the payload URL `https://YOUR_ADDRESS/github/marketplace` and the content type `application/json`. `RESEND_API_KEY` is a [Resend](https://resend.com/api-keys) key with sending access to your domain.

   ```sh
   npx wrangler secret put GITHUB_PRIVATE_KEY < path/to/private-key.pem
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put MARKETPLACE_WEBHOOK_SECRET
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put OPS_WEBHOOK_URL
   npx wrangler secret put RESEND_API_KEY
   ```

5. In `wrangler.jsonc` and `www/wrangler.jsonc`, set `routes` to your own domain. Then deploy the app, and the redirect from `www`:

   ```sh
   npm run deploy
   npm run deploy:www
   ```

6. If other people will use your copy, replace what's ours: `public/privacy.html`, `public/terms.html`, the name, the logo, and the people in `scripts/site-chrome.mjs`. The addresses in `src/email.ts` and `public/` point to tockodile.com. The licence also asks you to offer your users the source code, including your changes.

## Schedule a workflow

Tockodile can only start workflows that have the `workflow_dispatch` trigger. Add it, and remove `schedule` so the job doesn't run twice:

```yaml
on:
  workflow_dispatch:
```

1. Open `https://YOUR_ADDRESS/start` and sign in with GitHub.
2. Select **Choose repositories**, and pick where Tockodile can start jobs.
3. Choose the workflow file and when it should start.
4. Select **Add alerts**, and paste a Slack or Discord webhook URL. Tockodile sends a test message before it saves. You can do this later. Until then, Tockodile only emails the last person who saved a job, at most once a day.
5. Change the workflow file as shown above, then select **Run it now to check**.

The main buttons on the site go to `/start`. It opens `/app`, after signing in on GitHub if needed, so new and returning people use the same button. `/install` opens GitHub's page for choosing repositories, also after signing in.

A repository can have up to 20 schedules. Runs of one schedule must be at least 5 minutes apart, and jobs in one repository can be saved up to 40 times an hour. If you uninstall the App from a repository, Tockodile deletes its schedules, history, webhook, agent keys and the email address it kept. GitHub normally says when that happens. In case it doesn't, Tockodile checks each repository once a day, and deletes its data after three checks in a row find the App gone.

## Let an agent set it up

An AI agent can do the setup, and a person approves it once. `/agents` has a prompt to give an agent. `/llms.txt` is the guide that agents read. There's also an MCP server at `/mcp`, and a skill in `plugins/tockodile/skills/schedule-github-actions`.

Agents that ask for Markdown at `/`, `/agents` or `/when-to-use` get `/llms.txt`, so keep that file complete. After you change the skill, run `npm run skill`, which copies it to `/.well-known/agent-skills` with its new digest. `npx skills add https://tockodile.com` installs it from there. `server.json` is the entry for the MCP Registry, `public/mcp/server-card` describes the server to clients, and `.claude-plugin` is a Claude Code marketplace.

1. The agent sends the schedules to `POST /api/setups`, with no sign-in. It gets a link, a short code and a token to check on the setup.
2. The person opens the link, signs in, compares the code and approves. Nothing is scheduled until then.
3. The agent collects a key, once. The key can list, set and delete schedules on that repository. It can't show the webhook URL, change where alerts go or make more keys.

Each proposal has its own `Setup` Durable Object. When a person approves or rejects the proposal, its schedules and webhook URL are removed from that object. The outcome stays until 24 hours after the proposal, and then the object deletes itself.

A key is made when the agent collects it, and only its hash is stored. It stops working if the person who approved it can no longer write to the repository, which Tockodile checks with GitHub at most every 5 minutes. People with write access can revoke keys at `/app`. A repository can have up to 10.

If you change `SESSION_SECRET`, everyone is signed out, every agent key stops working, and so do the links in emails you've already sent.

## The agents repository

The skill, the plugin files and `server.json` are also at [tockodile-agents](https://github.com/JacobDavidAlcock/tockodile-agents), so that agents can install them from a small repository.

- **When you change those files here,** `.github/workflows/public-repo.yml` copies them there after the change reaches `main`.
- **When someone's change is merged there,** bring it back before the next copy. Until you do, the workflow fails instead of overwriting it:

  ```sh
  git clone https://github.com/JacobDavidAlcock/tockodile-agents ../tockodile-agents
  npm run public -- pull ../tockodile-agents
  npm run skill
  ```

Its README, licence, examples and issue forms are only there. `SHARED` in `scripts/public-repo.mjs` lists what's copied. The workflow uses a deploy key that can only write to that repository, in the `PUBLIC_REPO_KEY` secret.

## Emails

Tockodile sends two emails, through Resend. `src/email.ts` holds the words and layout, and `src/mail.ts` decides who gets them.

- **Welcome:** once, after someone first signs in.
- **A job didn't start, failed, was cancelled or timed out:** only if the repository has no webhook. Before sending, Tockodile checks that the person can still write to the repository. The email goes to the last person who saved a job there. Approving an agent's setup counts as saving one, but changes made with an agent key don't.

Both need a verified main address on GitHub, and the person's permission to read it. Without either, nothing is sent and everything else works. Each email about a problem has a link that stops them without signing in.

Tockodile sends up to 200 emails a day in all. Up to 100 of those can be welcomes, so a rush of sign-ups can't stop emails about problems. If it reaches either limit, it tells `OPS_WEBHOOK_URL` once that day. Change `DAILY_CAP` and `WELCOME_CAP` in `src/mail.ts` to suit your Resend plan. The sender and the links are set at the top of `src/email.ts`, so change those too if you use another domain.

## See where people stop

Every Monday at 09:00 London time, Tockodile posts totals for the last 28 days to `OPS_WEBHOOK_URL`. They show page views, sign-ins, how many people reached each step up to a job that worked, and where people came from. One Durable Object, `Stats`, holds the figures. `src/stats.ts` decides what's counted.

- **Page views** are counted by the Worker, so there's no script or cookie. Only the page, the day and the site that linked to it are kept.
- **Steps** are kept as dates against a GitHub user ID. Tockodile deletes them if the person takes back its access, or a year after they last sign in.
- **Someone who objects** goes in `NOT_COUNTED` in `wrangler.jsonc`, by GitHub user ID. Deploying deletes what was held about them. Put your own ID there too. Browsers that send Global Privacy Control are left out of the steps automatically.

If you add a public page outside `/blog` and `/vs`, add it to `run_worker_first` in `wrangler.jsonc` and to `COUNTED` in `src/markdown.ts`. If you change what's kept, change the privacy policy as well.

## Work on the code

```sh
npm test         # run the tests against a fake GitHub
npm run check    # check the types, the shared header and footer, and links
```

GitHub runs both on every push to `main` and every pull request. See [.github/workflows/check.yml](.github/workflows/check.yml).

## Watch that it's up

`GET /healthz` returns `{"ok":true}`. If a secret is missing or storage doesn't answer, it returns status 503. Point an uptime monitor at it.

## Licence

Tockodile is under the [GNU AGPL-3.0](LICENSE). You can use, change and host it. If you let other people use a changed copy over a network, you must offer them your source code.

These parts are different:

- `plugins/`, `.claude-plugin/` and `server.json` are under the [MIT licence](plugins/tockodile/LICENSE).
- The fonts in `public/fonts/` are under the SIL Open Font License, which is next to them.
- The licence doesn't cover the name, the logo, the crocodile drawings in `brand/` and `public/`, the photos in `public/team/`, or the articles in `public/blog/` and `public/vs/`.

To help, see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).
