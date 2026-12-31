import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * An agent key is tock_REPOID_, then 48 random hex digits and a 32-digit signature. The repository ID says
 * which object to ask. The signature lets made-up keys be refused without waking, or creating, any object.
 */
const KEY = /^tock_([1-9]\d{0,14})_([0-9a-f]{48})([0-9a-f]{32})$/;

export function newKey(env: Env, repoId: number): string {
  const random = randomBytes(24).toString("hex");
  return `tock_${repoId}_${random}${signature(env, repoId, random)}`;
}

/** Returns the repository ID in a key, or null if we never made the key. It may still have been revoked. */
export function keyRepo(env: Env, key: string): number | null {
  const match = key.match(KEY);
  if (!match) return null;
  const id = Number(match[1]);
  return timingSafeEqual(Buffer.from(signature(env, id, match[2]!)), Buffer.from(match[3]!)) ? id : null;
}

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function signature(env: Env, repoId: number, random: string): string {
  // An empty secret would make keys forgeable, so refuse to run without a real one.
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  return createHmac("sha256", env.SESSION_SECRET).update(`agent-key:${repoId}:${random}`).digest("hex").slice(0, 32);
}
