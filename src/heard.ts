import type { RepoRef } from "./github";
import { accountLink, scrub, tell } from "./ops";
import type { Repo } from "./repo";
import { error } from "./shared";

/** Answers to "Where did you hear about us?". The page's buttons send the names on the left. */
const ANSWERS: Record<string, string> = {
  ai: "An AI assistant or agent",
  search: "A search engine",
  github: "GitHub",
  friend: "A friend or colleague",
  social: "Social media",
  other: "Somewhere else",
};
const MAX_WORDS = 100;

/** Passes an answer to our own channel. Only the fact that we asked is stored, so that we ask once. */
export async function heard(env: Env, stub: DurableObjectStub<Repo>, repo: RepoRef, input: Record<string, unknown>): Promise<Response> {
  const from = typeof input.from === "string" ? input.from : "";
  if (from !== "skipped" && !Object.hasOwn(ANSWERS, from)) return error(400, "Pick one of the answers");
  if ((await stub.markAsked()) && from !== "skipped") {
    // Someone could paste anything here, so links and keys come out before it's cut short.
    const typed = from === "other" && typeof input.words === "string" ? input.words : "";
    const words = scrub(typed.slice(0, 1000).replace(/[\p{C}\s]+/gu, " ").trim()).slice(0, MAX_WORDS);
    const account = repo.name.split("/")[0]!;
    await tell(env, {
      kind: "heard",
      title: "Where someone heard about us",
      fields: { Account: account, "Heard from": ANSWERS[from]!, ...(words && { "In their words": words }) },
      link: accountLink(account),
    });
  }
  return new Response(null, { status: 204 });
}
