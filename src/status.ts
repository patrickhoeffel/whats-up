import type { StoredPerson } from "./types.ts";

/** Returns true when at least one person's visible status was reverted. */
export function revertExpiredStatuses(people: StoredPerson[], now: Date): boolean {
  let changed = false;
  for (const person of people) {
    if (!person.statusExpiresAt) continue;
    const expiry = Date.parse(person.statusExpiresAt);
    if (!Number.isFinite(expiry) || expiry > now.getTime()) continue;
    person.message = person.defaultMessage;
    person.interruptibility = person.defaultInterruptibility;
    person.statusSetAt = new Date(expiry).toISOString();
    person.statusExpiresAt = null;
    changed = true;
  }
  return changed;
}

/**
 * A current status with no stamp still needs a time on the bar.
 * Prefer the last time that person's record was saved. Otherwise use this read.
 */
export function stampMissingStatusTimes(people: StoredPerson[], now: Date): boolean {
  let changed = false;
  for (const person of people) {
    if (person.statusSetAt) continue;
    const updated = person.updatedAt ? Date.parse(person.updatedAt) : Number.NaN;
    person.statusSetAt = Number.isFinite(updated) ? new Date(updated).toISOString() : now.toISOString();
    changed = true;
  }
  return changed;
}

/** Call only when the message or interruptibility actually changed. */
export function noteStatusChange(person: StoredPerson, now: Date): void {
  person.statusSetAt = now.toISOString();
  const atDefault =
    person.message === person.defaultMessage && person.interruptibility === person.defaultInterruptibility;
  const minutes = person.defaultDurationMinutes;
  if (atDefault || minutes == null || minutes <= 0) {
    person.statusExpiresAt = null;
    return;
  }
  person.statusExpiresAt = new Date(now.getTime() + minutes * 60_000).toISOString();
}
