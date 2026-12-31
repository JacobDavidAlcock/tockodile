import { createHash, randomBytes } from "node:crypto";
import { waitUntil } from "cloudflare:workers";
import { welcome } from "./mail";
import { tellError } from "./ops";
import { countSignIn, countStart } from "./stats";

const SESSION = "__Host-session";
const PENDING = "__Host-signin";
/** GitHub's user tokens last 8 hours, so sessions do too. */
const SESSION_SECONDS = 8 * 60 * 60;
const SIGN_IN_SECONDS = 10 * 60;

export interface Session {
  token: string;
  login: string;
  /** GitHub's ID for the person, which stays the same if they change their username. */
  id: number;
}

const SETUP_PATH = /^\/setup\/[0-9a-f]{64}$/;
/** Our own paths that signing in may lead to, as well as setup pages. */
const RETURN_PATHS = ["/install", "/app?setup_action=request"];

/**
 * Sends the visitor to GitHub to sign in, and then to `wanted`. Anywhere that isn't listed above becomes
 * /app, so the link can't be used to send people elsewhere.
 */
export async function startSignIn(request: Request, env: Env, wanted = new URL(request.url).searchParams.get("next") ?? ""): Promise<Response> {
  countStart(request, env);
  const next = SETUP_PATH.test(wanted) || RETURN_PATHS.includes(wanted) ? wanted : "/app";
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: callbackUrl(request),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return redirect(url.toString(), cookie(PENDING, await seal(env, PENDING, { state, verifier, next }, SIGN_IN_SECONDS), SIGN_IN_SECONDS));
}

/** Handles GitHub's redirect back, and starts a session if everything matches. */
export async function finishSignIn(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const pending = await open<{ state: string; verifier: string; next: string }>(env, PENDING, request);
  const failed = (why = "failed") => {
    // An agent's setup is worth coming back to, so the page's button keeps it.
    const next = pending && SETUP_PATH.test(pending.next) ? `&next=${pending.next}` : "";
    return redirect(`/app?signin=${why}${next}`, cookie(PENDING, "", 0));
  };
  if (params.get("error") === "access_denied") return failed("cancelled");

  const code = params.get("code");
  if (!pending || !code || params.get("state") !== pending.state) return failed();

  let session: Session;
  try {
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "tockodile" },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: callbackUrl(request),
        code_verifier: pending.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const { access_token: token } = (await res.json()) as { access_token?: string };
    if (!token) return failed();
    const user = await fetch("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "tockodile" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!user.ok) return failed();
    const { login, id } = (await user.json()) as { login: string; id: number };
    session = { token, login, id };
  } catch {
    return failed();
  }
  welcome(env, session);
  if (session.id) countSignIn(request, env, session.id);
  return redirect(
    pending.next,
    cookie(SESSION, await seal(env, SESSION, session, SESSION_SECONDS), SESSION_SECONDS),
    cookie(PENDING, "", 0),
  );
}

export const readSession = (request: Request, env: Env) => open<Session>(env, SESSION, request);

/** Clears the cookie, and has GitHub cancel the token in it, so that a copy of the cookie stops working too. */
export async function signOut(request: Request, env: Env): Promise<Response> {
  const session = await readSession(request, env);
  if (session) waitUntil(cancelToken(env, session.token).catch((e) => tellError(env, "Signing out", e)));
  return redirect("/", cookie(SESSION, "", 0));
}

async function cancelToken(env: Env, token: string): Promise<void> {
  const res = await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`, {
    method: "DELETE",
    headers: {
      authorization: `Basic ${Buffer.from(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`).toString("base64")}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "tockodile",
    },
    body: JSON.stringify({ access_token: token }),
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  // 404 and 422 mean that the token had already ended.
  if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`GitHub said ${res.status} when cancelling a token`);
}

const callbackUrl = (request: Request) => new URL("/auth/callback", request.url).toString();

function redirect(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
}

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/** Encrypts a cookie's value. The name is bound in, so one cookie can't stand in for another. */
async function seal(env: Env, name: string, value: object, seconds: number): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify({ value, expires: Date.now() + seconds * 1000 }));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) }, await key(env), data);
  return Buffer.concat([iv, new Uint8Array(sealed)]).toString("base64url");
}

async function open<T>(env: Env, name: string, request: Request): Promise<T | null> {
  const raw = request.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!raw) return null;
  try {
    const bytes = Uint8Array.from(Buffer.from(raw, "base64url"));
    const data = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(name) },
      await key(env),
      bytes.slice(12),
    );
    const { value, expires } = JSON.parse(new TextDecoder().decode(data)) as { value: T; expires: number };
    return expires > Date.now() ? value : null;
  } catch {
    return null;
  }
}

function key(env: Env): Promise<CryptoKey> {
  // An empty secret would make sessions forgeable, so refuse to run without a real one.
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  const raw = Uint8Array.from(createHash("sha256").update(env.SESSION_SECRET).digest());
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
