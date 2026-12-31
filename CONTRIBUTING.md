# Contributing

For a small fix, open a pull request. For anything bigger, open an issue first, so we can agree on it before you spend time.

You need Node.js 22 or later. You don't need a Cloudflare account or a GitHub App: the tests use a fake GitHub.

```sh
npm install
npm test
npm run check
```

GitHub runs the same checks on your pull request.

| To change | Edit | Then run |
|---|---|---|
| How jobs start and alert | `src/`, with a test in `test/` | `npm test` |
| A page on the site | `public/` | `npm run check` |
| The header or footer | `scripts/site-chrome.mjs` | `npm run site` |
| What AI agents do | `plugins/tockodile/skills/schedule-github-actions/SKILL.md` | `npm run skill` |

If you change what's stored or who receives it, change `public/privacy.html` in the same pull request.

By contributing, you agree that your change is under the licence of the files you change: MIT for `plugins/`, `.claude-plugin/` and `server.json`, and the [AGPL-3.0](LICENSE) for everything else.
