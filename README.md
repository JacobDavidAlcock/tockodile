<p align="center">
  <a href="https://tockodile.com"><picture><source media="(prefers-color-scheme: dark)" srcset="brand/logo-on-dark.svg"><img src="brand/logo-on-light.svg" width="340" alt="Tockodile"></picture></a>
</p>

<h3 align="center">Starts scheduled GitHub Actions on time, and tells you if one doesn't run.</h3>

GitHub's own schedule can start hours late, or skip a run. Tockodile is a GitHub App that starts each workflow at the minute you set. Your jobs still run in GitHub Actions.

- **Use ours:** [sign in at tockodile.com](https://tockodile.com/start). It's free at the moment. Charging for repositories in a GitHub organisation is planned, and your own projects stay free.
- **Let an AI agent set it up:** see [tockodile-agents](https://github.com/JacobDavidAlcock/tockodile-agents).
- **Run it yourself:** [host your own copy](docs/self-hosting.md) on Cloudflare.

## What it can access

You choose the repositories. Tockodile asks for two permissions:

| Permission | What Tockodile does with it |
|---|---|
| **Actions**, read and write | Looks up workflows, starts them and checks how their runs went |
| **Email addresses**, read-only | Sends one welcome email, and tells you about problems if you have no Slack or Discord webhook |

It has no permission to open the files in your repository. But GitHub's Actions permission covers more than Tockodile uses. It also lets an app cancel, delete and approve runs, turn workflows off, and download logs and artifacts, which can include code. GitHub doesn't offer a smaller permission for starting workflows.

To check what Tockodile does, read [`src/github.ts`](src/github.ts), which makes the calls that start and check jobs. The calls made while you're signed in are in [`src/session.ts`](src/session.ts), [`src/shared.ts`](src/shared.ts) and [`src/index.ts`](src/index.ts). Reading the code can't prove what runs on tockodile.com. If that matters to you, host your own copy.

## Schedule a workflow

You need write access to the repository, and permission to install a GitHub App on it.

1. Open [tockodile.com/start](https://tockodile.com/start) and sign in with GitHub.
2. Select **Choose repositories**, and pick where Tockodile can start jobs.
3. Choose the workflow file and when it should start, then select **Save job**.
4. In the workflow file, replace `schedule` with `workflow_dispatch`. This trigger lets Tockodile start the workflow. If you keep `schedule` as well, the job runs twice.

   ```diff
    on:
   -  schedule:
   -    - cron: "0 2 * * *"
   +  workflow_dispatch:
   ```

5. Merge that change into the branch the job uses, then select **Run it now to check**.
6. Select **Add alerts**, and paste a Slack or Discord webhook URL. Tockodile sends a test message before it saves the URL.

If you skip step 6, Tockodile emails the last person who saved a job, at most once a day.

## Limits

| Limit | Value |
|---|---|
| Schedules in one repository | 20 |
| Shortest gap between runs of one schedule | 5 minutes |
| Job changes saved in one repository | 40 an hour |
| Agent keys in one repository | 10 |

Tockodile sends the start request on time, but the run can still wait for a GitHub runner. It can't pass inputs to a workflow, and it only works with github.com.

## Host your own copy

You need Node.js and a Cloudflare account. You don't need your own domain. Follow [Host your own copy](docs/self-hosting.md).

To see how the parts fit together first, read [How Tockodile works](docs/how-it-works.md).

## Change the code

The tests use a fake GitHub, so you don't need any accounts:

```sh
git clone https://github.com/JacobDavidAlcock/tockodile.git
cd tockodile
npm install
npm test
```

[CONTRIBUTING.md](CONTRIBUTING.md) says which files to edit. To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

Tockodile is under the [GNU AGPL-3.0](LICENSE). You can use, change and host it. If you let other people use a changed copy over a network, you must offer them your source code.

These parts are different:

- `plugins/`, `.claude-plugin/` and `server.json` are under the [MIT licence](plugins/tockodile/LICENSE).
- The fonts in `public/fonts/` are under the SIL Open Font License, which is next to them.
- The licence doesn't cover the name, the logo, the crocodile drawings in `brand/` and `public/`, the photos in `public/team/`, or the articles in `public/blog/` and `public/vs/`.
