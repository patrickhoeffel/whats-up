import { handSetTimes } from "./schedule.ts";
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
    person.statusEndChosen = false;
    person.statusNote = "";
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

/** When a planned Next time has arrived, it becomes the current status. */
export function applyDueNext(people: StoredPerson[], now: Date): boolean {
  let changed = false;
  for (const person of people) {
    if (!person.nextMessage || !person.nextAt) continue;
    const at = Date.parse(person.nextAt);
    if (!Number.isFinite(at) || at > now.getTime()) continue;
    person.message = person.nextMessage;
    person.interruptibility = person.nextInterruptibility ?? person.interruptibility;
    person.statusSetAt = new Date(at).toISOString();
    person.statusNote = person.nextNote;
    const typedEnd = person.nextEndsAt ? Date.parse(person.nextEndsAt) : Number.NaN;
    if (Number.isFinite(typedEnd) && typedEnd > at) {
      person.statusExpiresAt = new Date(typedEnd).toISOString();
      person.statusEndChosen = true;
    } else {
      person.statusExpiresAt =
        person.defaultDurationMinutes == null ? null : new Date(at + person.defaultDurationMinutes * 60_000).toISOString();
      person.statusEndChosen = false;
    }
    person.nextMessage = null;
    person.nextInterruptibility = null;
    person.nextAt = null;
    person.nextEndsAt = null;
    person.nextNote = "";
    changed = true;
  }
  return changed;
}

/** Move a clock time onto 00, 15, 30, or 45. Minutes 53–59 roll into the next hour. */
export function snapQuarter(date: Date): Date {
  const snapped = new Date(date.getTime());
  const rounded = Math.round(snapped.getMinutes() / 15) * 15;
  snapped.setMinutes(rounded, 0, 0);
  return snapped;
}

export function normalizeStatusText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Stamp when this hand-set status started, and when its timer runs out, on round quarter hours.
 * A start the person typed (`chosen`) is kept as typed. The default gets a timer too,
 * so choosing it by hand can cover a block for that long.
 */
export function noteStatusChange(person: StoredPerson, now: Date, chosen = false): void {
  const minutes = person.defaultDurationMinutes;
  const times = chosen
    ? { setAt: now, expiresAt: minutes && minutes > 0 ? new Date(now.getTime() + minutes * 60_000) : null }
    : handSetTimes(person, now, minutes);
  person.statusSetAt = times.setAt.toISOString();
  person.statusEndChosen = false;
  person.statusExpiresAt = times.expiresAt ? times.expiresAt.toISOString() : null;
}
