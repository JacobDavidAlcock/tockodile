import { Cron } from "croner";

/** sloppyRanges accepts 20/15, meaning 20-59/15, as GitHub does. */
const OPTIONS = { mode: "5-part", sloppyRanges: true } as const;

/** The expression is valid, but no date fits it, such as 30 February. */
export class NoMatch extends Error {}

/** Finds the first minute after `after` that matches. Throws if the cron or timezone is invalid. */
export function nextSlot(cron: string, timezone: string, after: number): number {
  const next = new Cron(cron, { ...OPTIONS, timezone }).nextRun(new Date(after));
  if (!next) throw new NoMatch("This cron expression never matches a date");
  return next.getTime();
}

/** Finds the next `count` times that match. There may be fewer. */
export function nextSlots(cron: string, timezone: string, after: number, count: number): number[] {
  return new Cron(cron, { ...OPTIONS, timezone }).nextRuns(count, new Date(after)).map((d) => d.getTime());
}

/** Finds the shortest gap, in milliseconds, between the next 100 runs. */
export function shortestGap(cron: string, timezone: string, after: number): number {
  const runs = nextSlots(cron, timezone, after, 100);
  return Math.min(...runs.slice(1).map((t, i) => t - runs[i]!));
}
