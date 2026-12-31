# Host your own copy

This guide gets a copy of Tockodile running on your Cloudflare account, with its own GitHub App.

You need:

- Node.js 22.19 or later
- a Cloudflare account
- a GitHub account that can create a GitHub App
- `git`, `openssl` and `perl`, which macOS and most Linux systems have

You don't need your own domain.

## Set it up

1. Get the code, install the dependencies and log in to Cloudflare:

   ```sh
   git clone https://github.com/JacobDavidAlcock/tockodile.git
   cd tockodile
   npm install
   npx wrangler login
   ```

2. Choose your address. `YOUR_ADDRESS` below means this address, without `https://`.

   - **On workers.dev:** it's `tockodile.YOUR_SUBDOMAIN.workers.dev`. Your subdomain is under **Workers & Pages** in the Cloudflare dashboard. In `wrangler.jsonc`, delete the `routes` line and set `workers_dev` to `true`.
   - **On your own domain:** the domain must be on your Cloudflare account. In `wrangler.jsonc`, change `tockodile.com` in `routes` to your domain.

   If you already have a Worker called `tockodile`, change `name` in `wrangler.jsonc`. Otherwise deploying replaces that Worker. The name is also the first part of a workers.dev address.

3. [Create a GitHub App](https://github.com/settings/apps/new) with these settings:

   | Setting | Value |
   |---|---|
   | Homepage URL | `https://YOUR_ADDRESS` |
   | Callback URL, or redirect URI | `https://YOUR_ADDRESS/auth/callback` |
   | Setup URL | `https://YOUR_ADDRESS/app`, with **Redirect on update** ticked |
   | Webhook URL | `https://YOUR_ADDRESS/github/webhook` |
   | Webhook secret | The output of `openssl rand -hex 32`. Keep it for step 5 |
   | Repository permissions | **Actions**: Read and write |
   | Account permissions | **Email addresses**: Read-only. Leave it out if you won't send emails |
   | Subscribe to events | **Workflow run** |
   | Where can this App be installed? | **Any account**, if other people will use it |

   Leave **Request user authorization (OAuth) during installation** unticked. It turns off the Setup URL.

4. In `wrangler.jsonc`, set these values. The first three are on the App's settings page:

   | Variable | Value |
   |---|---|
   | `GITHUB_APP_ID` | The App ID |
   | `GITHUB_CLIENT_ID` | The Client ID, which is different from the App ID |
   | `GITHUB_APP_SLUG` | The last part of the App's public URL, `github.com/apps/YOUR_SLUG` |
   | `NOT_COUNTED` | `""`, or GitHub user IDs to leave out of your usage figures |

5. Under **Credentials** in the App's settings, generate a client secret and a private key. Then store the secrets. For `SESSION_SECRET`, use a new output of `openssl rand -hex 32`. For `GITHUB_WEBHOOK_SECRET`, use the value from step 3. If Wrangler asks to create the Worker, say yes.

   ```sh
   npx wrangler secret put GITHUB_PRIVATE_KEY < path/to/private-key.pem
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET
   ```

6. Replace our address with yours, so that links, share tags and the instructions for AI agents point to your copy. If you skip this, agents that read your copy's guide will set up jobs on tockodile.com instead.

   ```sh
   git grep -lz 'https://tockodile\.com' -- public src plugins server.json | xargs -0 perl -pi -e 's#https://tockodile\.com#https://YOUR_ADDRESS#g'
   npm run skill
   ```

7. Deploy, then check that it's up:

   ```sh
   npm run deploy
   curl https://YOUR_ADDRESS/healthz
   ```

   ```json
   {"ok":true}
   ```

   If you get `{"ok":false}`, one of the four secrets is missing or storage didn't answer.

8. Open `https://YOUR_ADDRESS/start`, sign in and [schedule a workflow](../README.md#schedule-a-workflow).

## Turn on the optional parts

Tockodile works without these secrets. To set one, run `npx wrangler secret put` with its name.

| Secret | What it turns on |
|---|---|
| `OPS_WEBHOOK_URL` | Messages to your own Discord channel, through a Discord webhook: sign-ups, uninstalls, new schedules, agent setups, errors and usage totals |
| `RESEND_API_KEY` | Emails, through a [Resend](https://resend.com/api-keys) key with sending access to your domain. First, set `FROM` and `REPLY_TO` in `src/email.ts`, and deploy again |
| `MARKETPLACE_WEBHOOK_SECRET` | Plan changes from a GitHub Marketplace listing. Use a new output of `openssl rand -hex 32`, and enter the same value on the listing's **Webhook** page, with the payload URL `https://YOUR_ADDRESS/github/marketplace` and the content type `application/json` |

If you use your own domain and want `www` to redirect to it, change the domain in `www/index.js` and `www/wrangler.jsonc`, then run `npm run deploy:www`.

## Before other people use your copy

Replace what's ours:

- the privacy policy and terms, in `public/privacy.html` and `public/terms.html`
- the contact form in `public/contact.html`, which sends messages to us, and the address `hello@tockodile.com`
- the name, the logo, and the people in `scripts/site-chrome.mjs`. Run `npm run site` after you change that file

The licence also asks you to offer your users the source code, including your changes.

## Look after your copy

- **Watch that it's up:** point an uptime monitor at `https://YOUR_ADDRESS/healthz`. It returns status 200 when Tockodile is ready, and 503 when it isn't.
- **Change how many emails it sends:** set `DAILY_CAP` and `WELCOME_CAP` in `src/mail.ts` to suit your Resend plan. By default it sends up to 200 emails a day, and up to 100 of those can be welcomes.
- **Leave someone out of the usage figures:** add their GitHub user ID to `NOT_COUNTED` in `wrangler.jsonc`, with commas between IDs. Deploying deletes what was held about them.
- **Change `SESSION_SECRET` only if you have to.** Everyone is signed out. Agent keys, and the links in emails you've already sent, stop working.
