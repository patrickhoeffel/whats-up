import { PERSON_IDS } from "./types.ts";
import type { PersonId } from "./types.ts";

export type HouseholdPersonLink = {
  id: string;
  googleSub: string | null;
};

export type AccountDecision =
  | { ok: true; personId: string; claim: boolean }
  | { ok: false; reason: "unknown" | "already-linked" };

/** email (lowercase) → person id. Built from HOUSEHOLD_GOOGLE_ACCOUNTS. */
export function parseHouseholdAccounts(raw: string | undefined): Map<string, string> {
  const byEmail = new Map<string, string>();
  const seenPerson = new Set<string>();
  if (!raw?.trim()) return byEmail;
  for (const part of raw.split(",")) {
    const piece = part.trim();
    if (!piece) continue;
    const splitAt = piece.indexOf(":");
    if (splitAt <= 0) continue;
    const personId = piece.slice(0, splitAt).trim();
    const email = piece.slice(splitAt + 1).trim().toLowerCase();
    if (!PERSON_IDS.includes(personId as PersonId)) continue;
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 120) continue;
    if (seenPerson.has(personId) || byEmail.has(email)) continue;
    byEmail.set(email, personId);
    seenPerson.add(personId);
  }
  return byEmail;
}

/**
 * Match a Google account to one of the four people.
 * An existing link (Google sub) wins. A new account can claim a person only
 * when their email is on the allowlist and that person is not already linked.
 */
export function resolveGoogleAccount(
  people: readonly HouseholdPersonLink[],
  account: { sub: string; email: string },
  allowlist: ReadonlyMap<string, string>,
): AccountDecision {
  const sub = account.sub.trim();
  const email = account.email.trim().toLowerCase();
  if (!sub || !email) return { ok: false, reason: "unknown" };
  const linked = people.find((person) => person.googleSub === sub);
  if (linked) return { ok: true, personId: linked.id, claim: false };
  const personId = allowlist.get(email);
  if (!personId) return { ok: false, reason: "unknown" };
  const person = people.find((item) => item.id === personId);
  if (!person) return { ok: false, reason: "unknown" };
  if (person.googleSub && person.googleSub !== sub) return { ok: false, reason: "already-linked" };
  return { ok: true, personId, claim: !person.googleSub };
}

export function onCloudRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.K_SERVICE?.trim());
}
