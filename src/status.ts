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
    const atDefault =
      person.message === person.defaultMessage && person.interruptibility === person.defaultInterruptibility;
    person.statusExpiresAt =
      atDefault || person.defaultDurationMinutes == null
        ? null
        : new Date(at + person.defaultDurationMinutes * 60_000).toISOString();
    person.nextMessage = null;
    person.nextInterruptibility = null;
    person.nextAt = null;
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
 * The old preset button stored the status already on screen as every new name's message.
 * Two names then applied the same text, so the second tap looked like it did nothing.
 * A shared message keeps the name that already matches it. The other names become their labels.
 * A preset with its own message, including a shorter label for a longer phrase, stays as saved.
 */
export function repairCopiedPresets<T extends { label: string; message: string }>(presets: readonly T[]): T[] {
  const counts = new Map<string, number>();
  for (const preset of presets) {
    const key = normalizeStatusText(preset.message);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let changed = false;
  const next = presets.map((preset) => {
    const key = normalizeStatusText(preset.message);
    const label = preset.label.replace(/\s+/g, " ").trim().slice(0, 140);
    if (!key || !label || (counts.get(key) ?? 0) < 2) return preset;
    if (normalizeStatusText(label) === key) return preset;
    changed = true;
    return { ...preset, message: label };
  });
  return changed ? next : (presets as T[]);
}

/** Stamp when this status started, and when it should fall back to the default. */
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
