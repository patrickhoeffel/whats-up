import { PERSON_IDS } from "./types.ts";

/** Stable person ids, in the viewer's own order. Unknown ids are dropped. Missing people are appended. */
export function normalizeOrder(order: readonly string[] | null | undefined, ids: readonly string[] = PERSON_IDS): string[] {
  const known = new Set(ids);
  const next: string[] = [];
  for (const id of order ?? []) {
    if (known.has(id) && !next.includes(id)) next.push(id);
  }
  for (const id of ids) {
    if (!next.includes(id)) next.push(id);
  }
  return next;
}

export function applyPersonOrder<T extends { id: string }>(people: readonly T[], order: readonly string[] | null | undefined): T[] {
  const byId = new Map(people.map((person) => [person.id, person]));
  return normalizeOrder(
    order,
    people.map((person) => person.id),
  )
    .map((id) => byId.get(id))
    .filter((person): person is T => person !== undefined);
}
