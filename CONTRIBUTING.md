# Contributing

For a small fix, open a pull request. For anything bigger, open an issue first, so we can agree on it before you spend time.

You need Node.js 22.19 or later. You don't need a Cloudflare account or a GitHub App: the tests use a fake GitHub.

```sh
npm install
npm test
npm run check
```

`npm test` runs the tests. `npm run check` checks the types, the shared header and footer, and links. GitHub runs both on your pull request.

[How Tockodile works](docs/how-it-works.md) explains the design.

## Find the file to edit

| To change | Edit | Then run |
|---|---|---|
| How jobs start and alert | `src/`, with a test in `test/` | `npm test` |
| A page on the site | `public/` | `npm run check` |
| The header or footer | `scripts/site-chrome.mjs` | `npm run site` |
| What AI agents do | `plugins/tockodile/skills/schedule-github-actions/SKILL.md` | `npm run skill` |

If you change what's stored or who receives it, change `public/privacy.html` in the same pull request.

## Add a page to the site

1. Add the page to `public/`, with the header and footer markers from an existing page.
2. If it isn't under `/blog` or `/vs`, add its address to `run_worker_first` in `wrangler.jsonc` and to `COUNTED` in `src/markdown.ts`. This counts its views.
3. If it's under `/blog` or `/vs`, add it to `FOOTER` in `scripts/site-chrome.mjs`.
4. Run `npm run site`, then `npm run check`.

## Change what AI agents read

Agents that ask for Markdown at `/`, `/agents` or `/when-to-use` get `public/llms.txt`. Keep that file complete, because it's the only page they see.

If you change the skill, run `npm run skill`. It copies the skill to `public/.well-known/agent-skills` and updates its digest, which is a checksum that installers compare.

| File | Who reads it |
|---|---|
| `server.json` | The MCP Registry |
| `public/mcp/server-card` | MCP clients |
| `.claude-plugin/` | Claude Code, as a plugin marketplace |

## Keep tockodile-agents in step

This part is for maintainers. The skill, the plugin files and `server.json` are also at [tockodile-agents](https://github.com/JacobDavidAlcock/tockodile-agents), so that agents can install them from a small repository. `SHARED` in `scripts/public-repo.mjs` lists what's copied.

When you change those files here, `.github/workflows/public-repo.yml` copies them there after the change reaches `main`. It uses a deploy key that can only write to that repository, in the `PUBLIC_REPO_KEY` secret.

If someone's change is merged there first, the workflow fails instead of overwriting it. Bring the change back here:

```sh
git clone https://github.com/JacobDavidAlcock/tockodile-agents ../tockodile-agents
npm run public -- pull ../tockodile-agents
npm run skill
```

The README, licence, examples and issue forms for that repository are only there.

## Licence

By contributing, you agree that your change is under the licence of the files you change: MIT for `plugins/`, `.claude-plugin/` and `server.json`, and the [AGPL-3.0](LICENSE) for everything else.
