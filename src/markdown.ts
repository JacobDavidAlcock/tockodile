/**
 * Gives agents the guide in place of these pages. Claude Code, Cursor and OpenCode ask for
 * `text/markdown` first, and browsers never do. There's one guide, so there's one file to keep right.
 * Pages here are listed in run_worker_first in wrangler.jsonc.
 */
const GUIDE = "/llms.txt";
const PAGES = ["/", "/agents", "/when-to-use"];
/** Addresses that agents try by adding .md to a page. */
const MARKDOWN = ["/index.md", "/agents.md", "/when-to-use.md"];

/** Answers a request for one of the pages above, or returns null if this isn't one. */
export async function markdownRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const isPage = PAGES.includes(path);
  if ((!isPage && !MARKDOWN.includes(path)) || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const asMarkdown = !isPage || prefersMarkdown(request.headers.get("accept") ?? "");
  const asset = await env.ASSETS.fetch(asMarkdown ? new Request(new URL(GUIDE, request.url), request) : request);
  const response = new Response(asset.body, asset);
  if (isPage) response.headers.append("vary", "Accept");
  if (asMarkdown) response.headers.set("content-type", "text/markdown; charset=utf-8");
  return response;
}

/** The other public pages. They only come through the Worker so that visits can be counted without a script. */
const COUNTED = /^\/(?:blog|vs)(?:\/|$)|^\/(?:contact|privacy|terms)$/;

/** Answers a request for one of those, or returns null if there isn't one. */
export async function pageRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  if (!COUNTED.test(path) || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const asset = await env.ASSETS.fetch(request);
  return asset.status === 404 ? null : asset;
}

/** Says whether an Accept header puts Markdown before HTML, by q value and then by order. */
export function prefersMarkdown(accept: string): boolean {
  const types = accept.toLowerCase().split(",").map((part) => {
    const [type, ...params] = part.split(";").map((s) => s.trim());
    const q = Number(params.find((p) => p.startsWith("q="))?.slice(2) ?? 1);
    return { type, q: Number.isFinite(q) ? q : 0 };
  });
  const markdown = types.findIndex((t) => t.type === "text/markdown");
  const html = types.findIndex((t) => t.type === "text/html");
  if (markdown < 0 || types[markdown]!.q === 0) return false;
  if (html < 0) return true;
  return types[markdown]!.q > types[html]!.q || (types[markdown]!.q === types[html]!.q && markdown < html);
}
