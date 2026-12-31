import { sign } from "node:crypto";

const API = "https://api.github.com";
const TIMEOUT_MS = 10_000;

export interface WorkflowRun {
  id: number;
  status: string | null;
  conclusion: string | null;
  html_url: string;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    /** Whether the same request could succeed later without anyone changing anything. */
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface RepoRef {
  /** GitHub's ID, which stays the same if the repository is renamed. */
  id: number;
  /** The full name, such as octocat/hello-world. */
  name: string;
}

/**
 * Calls GitHub as the App's installation on one repository. Addresses use the repository's ID, as GitHub's own
 * redirects do, so jobs keep starting after a rename, even if someone else takes the old name.
 */
export class GitHub {
  #token?: { value: Promise<string>; expires: number };

  constructor(
    private env: Env,
    private repo: RepoRef,
  ) {}

  /** Throws a GitHubError if the workflow doesn't exist or the App can't see it. */
  async checkWorkflow(workflow: string): Promise<void> {
    await this.#call("GET", `/actions/workflows/${encodeURIComponent(workflow)}`);
  }

  async dispatch(workflow: string, ref: string): Promise<{ id: number; url: string }> {
    const res = await this.#call<{ workflow_run_id: number; html_url: string }>(
      "POST",
      `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { ref },
    );
    return { id: res.workflow_run_id, url: res.html_url };
  }

  getRun(id: number): Promise<WorkflowRun> {
    return this.#call("GET", `/actions/runs/${id}`);
  }

  /** Lists runs of a workflow that this App started at or after `since` (epoch ms), oldest first. */
  async runsStartedSince(workflow: string, since: number): Promise<WorkflowRun[]> {
    const query = new URLSearchParams({
      event: "workflow_dispatch",
      actor: botLogin(this.env),
      created: `>=${new Date(since).toISOString().slice(0, 19)}Z`,
      per_page: "50",
    });
    const res = await this.#call<{ workflow_runs: WorkflowRun[] }>(
      "GET",
      `/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`,
    );
    return res.workflow_runs.reverse();
  }

  /** Says whether a person can write to the repository now. The ID is checked too, in case someone else has taken their old username. */
  async canWrite(user: number, login: string): Promise<boolean> {
    return (await this.writerId(login)) === user;
  }

  /** Returns the GitHub ID of whoever has this username, or null if they can't write to the repository now. */
  async writerId(login: string): Promise<number | null> {
    try {
      const { permission, user: found } = await this.#call<{ permission: string; user: { id: number } | null }>(
        "GET", `/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return found && ["admin", "write"].includes(permission) ? found.id : null;
    } catch (e) {
      // The App has been removed, the repository is gone or the username is.
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.#installationToken();
    try {
      return await request<T>(method, `/repositories/${this.repo.id}${path}`, token, body);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 401) this.#token = undefined;
      throw e;
    }
  }

  #installationToken(): Promise<string> {
    // Tokens last an hour. Concurrent callers share one request.
    if (this.#token && this.#token.expires > Date.now()) return this.#token.value;
    const value = this.#mintToken();
    this.#token = { value, expires: Date.now() + 50 * 60_000 };
    value.catch(() => (this.#token = undefined));
    return value;
  }

  async #mintToken(): Promise<string> {
    const jwt = appJwt(this.env);
    const installation = await request<{ id: number }>("GET", `/repositories/${this.repo.id}/installation`, jwt);
    const { token } = await request<{ token: string }>(
      "POST",
      `/app/installations/${installation.id}/access_tokens`,
      jwt,
      { repository_ids: [this.repo.id], permissions: { actions: "write" } },
    );
    return token;
  }
}

/** The person's main email address if GitHub has verified it. Null if not, or if they haven't let the App see it. */
export async function verifiedEmail(token: string): Promise<string | null> {
  try {
    const emails = await request<{ email: string; primary: boolean; verified: boolean }[]>("GET", "/user/emails", token);
    return emails.find((e) => e.primary && e.verified)?.email ?? null;
  } catch (e) {
    if (e instanceof GitHubError) return null;
    throw e;
  }
}

/** Says whether the App is installed on a repository, given its full name or its ID. */
export async function isInstalled(env: Env, repo: string | number): Promise<boolean> {
  try {
    await request("GET", `/${typeof repo === "number" ? "repositories" : "repos"}/${repo}/installation`, appJwt(env));
    return true;
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (e.status === 404) return false;
    // Our App's own credentials are wrong. Signing in again wouldn't help, so don't let it look that way.
    if (e.status === 401) throw new Error("GitHub refused the App's own credentials");
    throw e;
  }
}

/** The login GitHub shows as the actor on runs this App starts. */
export function botLogin(env: Env): string {
  return `${env.GITHUB_APP_SLUG}[bot]`;
}

function appJwt(env: Env): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // Backdated a minute, as GitHub advises, in case the clocks differ.
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID })}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), env.GITHUB_PRIVATE_KEY).toString("base64url")}`;
}

/** Calls GitHub's API. Throws a GitHubError unless it succeeds. */
export async function request<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(API + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2026-03-10",
        "user-agent": "tockodile",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    throw new GitHubError("GitHub didn't respond", true);
  }
  if (res.ok) return JSON.parse(text) as T;

  const rateLimited =
    res.status === 429 || res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0";
  let message = "";
  try {
    message = (JSON.parse(text) as { message?: string }).message ?? "";
  } catch {
    // Outage pages are HTML. The status code is enough.
  }
  throw new GitHubError(
    `GitHub said ${res.status}${message && `: ${message}`}`,
    res.status >= 500 || res.status === 401 || rateLimited,
    res.status,
  );
}
