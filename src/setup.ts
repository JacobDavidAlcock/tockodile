import { DurableObject } from "cloudflare:workers";
import { accountLink, type OpsEvent, tell } from "./ops";
import type { ScheduleInput } from "./repo";

const DAY = 24 * 60 * 60_000;
/** An approval that hasn't finished by now has crashed, so the person can try again. */
const APPROVAL_TIMEOUT = 2 * 60_000;

export type NamedSchedule = ScheduleInput & { name: string };

export interface Proposal {
  repo: string;
  /** The name the agent gave itself. Not verified. */
  client: string;
  schedules: NamedSchedule[];
  /** A Slack or Discord webhook URL, if the agent supplied one. */
  alerts: string | null;
}

export type ScheduleResult = { name: string; next?: string; error?: string };

export type Grant = { repoId: number; keyId: string };

interface Stored {
  proposal: Proposal;
  code: string;
  tokenHash: string;
  expires: number;
  state: "pending" | "approved" | "rejected";
  approvingSince: number | null;
  results: ScheduleResult[];
  /** Where the agent collects its key, once approved. The key itself is never stored. */
  grant: Grant | null;
}

/** Once it's decided, the proposal has done its job. Its webhook URL is a secret, so it goes at once. */
const forget = (proposal: Proposal): Proposal => ({ ...proposal, schedules: [], alerts: null });

/** One proposal from an agent, waiting for a person. It deletes itself after 24 hours, whatever happened. */
export class Setup extends DurableObject<Env> {
  create(proposal: Proposal, code: string, tokenHash: string): string {
    const expires = Date.now() + DAY;
    this.#save({ proposal, code, tokenHash, expires, state: "pending", approvingSince: null, results: [], grant: null });
    void this.ctx.storage.setAlarm(expires);
    // Anyone can propose, so these share a key and can't crowd out other events.
    this.#tell(proposal, {
      kind: "proposed",
      title: "An AI agent wants to set up schedules",
      note: "You'll hear about new requests at most once an hour.",
      key: "setup-proposed",
    });
    return new Date(expires).toISOString();
  }

  /** Returns what a person needs to decide, or null if there's no such setup. */
  view() {
    const setup = this.#load();
    return setup ? { ...setup.proposal, code: setup.code, state: setup.state, results: setup.results } : null;
  }

  /** Reserves the setup for one approval at a time. */
  claim(): boolean {
    const setup = this.#load();
    if (setup?.state !== "pending" || this.#approving(setup)) return false;
    // Too close to deletion for the agent to collect its key.
    if (setup.expires - Date.now() < APPROVAL_TIMEOUT) return false;
    this.#save({ ...setup, approvingSince: Date.now() });
    return true;
  }

  /** Undoes claim(), so the person can fix the problem and approve again. */
  release(): void {
    const setup = this.#load();
    if (setup) this.#save({ ...setup, approvingSince: null });
  }

  approve(grant: Grant, results: ScheduleResult[]): void {
    const setup = this.#load();
    if (!setup) return;
    this.#save({ ...setup, proposal: forget(setup.proposal), state: "approved", approvingSince: null, results, grant });
    this.#tell(setup.proposal, {
      kind: "approved",
      title: "An AI agent's setup was approved",
      link: accountLink(setup.proposal.repo.split("/")[0]!),
      key: `setup-approved:${this.ctx.id}`,
    });
  }

  reject(): boolean {
    const setup = this.#load();
    if (setup?.state !== "pending" || this.#approving(setup)) return false;
    this.#save({ ...setup, proposal: forget(setup.proposal), state: "rejected" });
    // Shares a key too: anyone could propose setups and reject them.
    this.#tell(setup.proposal, {
      kind: "rejected",
      title: "An AI agent's setup was turned down",
      note: "You'll hear about these at most once an hour.",
      key: "setup-rejected",
    });
    return true;
  }

  /** Tells the agent what happened, or returns null if the token is wrong. */
  poll(tokenHash: string) {
    const setup = this.#load();
    if (!setup || setup.tokenHash !== tokenHash) return null;
    return { state: setup.state, repo: setup.proposal.repo, results: setup.results, grant: setup.grant };
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  #approving = (setup: Stored) => setup.approvingSince !== null && Date.now() - setup.approvingSince < APPROVAL_TIMEOUT;

  #load(): Stored | undefined {
    const setup = this.ctx.storage.kv.get<Stored>("setup");
    return setup && setup.expires > Date.now() ? setup : undefined;
  }

  #save(setup: Stored): void {
    this.ctx.storage.kv.put("setup", setup);
  }

  #tell({ repo, client, schedules }: Proposal, event: OpsEvent): void {
    // The owner only: repository and workflow names can be private.
    const fields = { Account: repo.split("/")[0]!, "Agent calls itself": client, "Schedules asked for": schedules.length };
    this.ctx.waitUntil(tell(this.env, { ...event, fields }));
  }
}
