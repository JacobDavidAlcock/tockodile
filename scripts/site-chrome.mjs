// Writes the shared header and footer into every page in public/ that has these markers:
//   <!-- site-header --><!-- /site-header -->   <!-- site-footer --><!-- /site-footer -->
// `npm run site` updates the pages. `npm run site -- --check` changes nothing and fails if one is out of date.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Pages that aren't ready to link to, such as "/changelog". To switch one on, delete it from this list and run `npm run site`.
const NOT_YET = [];

const HEADER = [
  ["Set up", "/#install"],
  ["AI agents", "/agents"],
  ["Compare", "/vs"],
  ["Pricing", "/#pricing"],
];

const FOOTER = {
  Product: [
    ["Continue with GitHub", "/start"],
    ["Pricing", "/#pricing"],
    ["If GitHub is down", "/#down"],
    ["Your jobs", "/app"],
  ],
  Help: [
    ["Set up", "/#install"],
    ["AI agents", "/agents"],
    ["When to use it", "/when-to-use"],
    ["Contact", "/contact"],
  ],
  Compare: [
    ["GitHub’s own schedule", "/vs/github-schedule"],
    ["cron-job.org", "/vs/cron-job-org"],
    ["Cloudflare Worker", "/vs/cloudflare-worker"],
    ["Actions Cron", "/vs/actions-cron"],
    ["Exectly", "/vs/exectly"],
    ["Compare them all", "/vs"],
  ],
  Guides: [
    ["Jobs that start late", "/blog/github-actions-cron-delayed"],
    ["Jobs that don’t run", "/blog/github-actions-schedule-not-running"],
    ["Turned off after 60 days", "/blog/scheduled-workflow-disabled-60-days"],
    ["Set the timezone", "/blog/github-actions-cron-timezone"],
    ["Get told about missed runs", "/blog/github-actions-missed-run-alerts"],
    ["Start a workflow by API", "/blog/trigger-github-actions-workflow-api"],
    ["Fix API errors", "/blog/workflow-dispatch-api-errors"],
    ["Replace a keepalive action", "/blog/keepalive-workflow-alternatives"],
    ["Study: GitHub’s scheduler", "/blog/github-actions-scheduler-study"],
    ["All guides", "/blog"],
  ],
};
const PEOPLE = [
  ["Jacob", "Builds Tockodile", "/team/jacob.jpg", "https://github.com/JacobDavidAlcock"],
  ["Savva", "Director, Turtledove Cyber", "/team/savva.jpg", "https://turtledovecyber.com/about/"],
];
const LEGAL = [["Privacy", "/privacy"], ["Terms", "/terms"]];
const SHORT_FOOTER = [["Contact", "/contact"], ...LEGAL];

// These pages get a header with only the person's username and "Sign out", and a short footer.
const SIGNED_IN = ["/app", "/setup"];

// Served by the Worker, so there's no file to look for.
const ROUTES = ["/start"];

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
/** Both fonts, so the header's text doesn't change shape as a page loads. */
const FONTS = ["paytone-one-latin", "figtree-latin-var"].map((f) => `<link rel="preload" href="/fonts/${f}.woff2" as="font" type="font/woff2" crossorigin>\n`).join("");
const STYLES = '<link rel="stylesheet" href="/site.css">';
const NOTE = "<!-- Written by scripts/site-chrome.mjs. Don't edit it here. -->";

const link = (page, [text, href], cls) => {
  const current = href === page ? "page" : href !== "/" && page.startsWith(`${href}/`) ? "true" : "";
  return `<a${cls ? ` class="${cls}"` : ""} href="${href}"${current && ` aria-current="${current}"`}>${text}</a>`;
};
const list = (page, links, cls = "") =>
  `<ul${cls && ` class="${cls}"`}>${links.filter(([, href]) => !NOT_YET.includes(href)).map((l) => `<li>${link(page, l)}</li>`).join("")}</ul>`;
const logo = (page) => link(page, ['<img src="/logo.svg" width="169" height="34" alt="Tockodile">', "/"], "site-logo");
const skip = '<a class="site-skip" href="#site-content">Skip to content</a>';
const content = '<span id="site-content" tabindex="-1"></span>';

const start = (page) => link(page, ["Continue with GitHub", "/start"], "site-start");
// page.js shows #who once it knows who's signed in. app.js shows #headerStart if nobody is.
const account = `<form class="site-account" method="post" action="/logout" id="who" hidden><span id="login"></span><button>Sign out</button></form>
  <a class="site-start" id="headerStart" href="/start" hidden>Continue with GitHub</a>`;

const header = (page) => SIGNED_IN.includes(page) ? `<header class="site-header">
  ${skip}
  ${logo(page)}
  ${account}
  ${content}
</header>` : `<header class="site-header">
  ${skip}
  ${logo(page)}
  <button class="site-menu" type="button" popovertarget="site-nav">Menu<span></span></button>
  <nav class="site-nav" id="site-nav" aria-label="Main" popover>
    ${list(page, HEADER)}
    ${start(page)}
  </nav>
  ${content}
</header>`;

const croc = '<img class="site-asleep" src="/asleep.svg" width="252" height="68" alt="" loading="lazy">';

const footer = (page) => SIGNED_IN.includes(page) ? `<footer class="site-footer site-footer-short">
  ${croc}
  <div class="site-water"><nav aria-label="Help and legal">${list(page, SHORT_FOOTER)}</nav></div>
</footer>` : `<footer class="site-footer">
  <div class="site-footer-top">
    <div class="site-email"><p>Questions?</p><a href="mailto:hello@tockodile.com">hello@tockodile.com</a></div>
    ${Object.entries(FOOTER).map(([title, links]) => `<nav aria-label="${title}"><h2>${title}</h2>${list(page, links)}</nav>`).join("\n    ")}
    <section class="site-built" aria-label="Who makes Tockodile">
      <p>Built by <a href="https://turtledovecyber.com">Turtledove Cyber</a>, a cyber security company in Sheffield, UK.</p>
      <ul>${PEOPLE.map(([name, role, photo, href]) => `<li><a href="${href}"><img src="${photo}" width="40" height="40" alt="" loading="lazy"><span><b>${name}</b> ${role}</span></a></li>`).join("")}</ul>
    </section>
  </div>
  ${croc}
  <div class="site-water"><nav aria-label="Legal">${list(page, LEGAL)}</nav><p>We also make <a href="https://sendm8.com">sendm8</a>.</p></div>
</footer>`;

const fileFor = (path) => [`${path}.html`, `${path}/index.html`].map((f) => PUBLIC + f.slice(1)).find(existsSync);

/** Lists guides and comparisons that the footer leaves out, so a new one can't be forgotten. */
function missingLinks() {
  const linked = Object.values(FOOTER).flat().map(([, href]) => href);
  return ["blog", "vs"]
    .flatMap((dir) => readdirSync(`${PUBLIC}${dir}`).filter((f) => f.endsWith(".html") && f !== "index.html").map((f) => `/${dir}/${f.slice(0, -5)}`))
    .filter((href) => !linked.includes(href) && !NOT_YET.includes(href));
}

/** Lists links to pages or sections that don't exist. */
function deadLinks() {
  const hrefs = [...HEADER, ...Object.values(FOOTER).flat(), ...LEGAL].map(([, href]) => href);
  return [...new Set(hrefs)].filter((href) => {
    if (NOT_YET.includes(href) || ROUTES.includes(href)) return false;
    const [path, id] = href.split("#");
    const file = fileFor(path === "/" ? "/index" : path);
    return !file || (id && !readFileSync(file, "utf8").includes(` id="${id}"`));
  });
}

function fill(html, name, markup, file) {
  const open = `<!-- ${name} -->`;
  const close = `<!-- /${name} -->`;
  const [before, rest, ...extra] = html.split(open);
  if (rest === undefined && !html.includes(close)) return html;
  const parts = rest?.split(close) ?? [];
  if (extra.length || parts.length !== 2) throw new Error(`${file}: needs one ${open} followed by one ${close}`);
  return `${before}${open}\n${NOTE}\n${markup}\n${close}${parts[1]}`;
}

const check = process.argv.includes("--check");
const problems = deadLinks().map((href) => `${href} is linked to, but doesn't exist`);
problems.push(...missingLinks().map((href) => `${href} isn't in the footer. Add it to FOOTER`));
const files = readdirSync(PUBLIC, { recursive: true }).filter((f) => f.endsWith(".html")).map((f) => f.replaceAll("\\", "/")).sort();

for (const file of files) {
  const page = `/${file.replace(/\.html$/, "").replace(/(^|\/)index$/, "")}`;
  const old = readFileSync(PUBLIC + file, "utf8");
  let html = fill(old, "site-header", header(page), file);
  html = fill(html, "site-footer", footer(page), file);
  if (!html.includes("<!-- site-header -->") || !html.includes("<!-- site-footer -->")) {
    console.log(`${file}: no markers for a shared ${html.includes("<!-- site-header -->") ? "footer" : html.includes("<!-- site-footer -->") ? "header" : "header or footer"}`);
  }
  if (html.includes("<!-- site-")) html = html.replace(/<link rel="preload"[^>]*as="font"[^>]*>\n/g, "").replace(/(?=<link rel="stylesheet"|<style>)/, FONTS);
  // Last in the head, so it wins over the page's own styles.
  if (html.includes("<!-- site-") && !html.includes(STYLES)) html = html.replace("</head>", `${STYLES}\n</head>`);
  if (html === old) continue;
  if (check) problems.push(`${file} is out of date. Run \`npm run site\``);
  else {
    writeFileSync(PUBLIC + file, html);
    console.log(`${file}: updated`);
  }
}

for (const href of NOT_YET) if (fileFor(href)) console.log(`${href} exists now. Delete it from NOT_YET to link to it`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
