import type { Household, Person } from "./types.ts";

/**
 * The household as `viewer` may see it.
 * Someone who has hidden from the viewer keeps their name and color, with no status, day, or presets.
 * Who each person hides from is theirs alone, so it is only sent back to them.
 */
export function householdFor(household: Household, viewer: string | null): Household {
  if (!viewer) return household;
  return { ...household, people: household.people.map((person) => personFor(person, viewer)) };
}

function personFor(person: Person, viewer: string): Person {
  if (person.id === viewer) return person;
  const shared: Person = { ...person, hiddenFrom: [] };
  if (!person.hiddenFrom.includes(viewer)) return shared;
  return {
    ...shared,
    hidden: true,
    message: "",
    interruptibility: "available",
    presets: [],
    events: [],
    routines: { weekday: [], weekend: [] },
    calendarConnected: false,
    calendarError: null,
    calendarLoadedAt: null,
    statusSetAt: null,
    statusExpiresAt: null,
    statusEndChosen: false,
    statusNote: "",
    defaultMessage: "",
    nextMessage: null,
    nextInterruptibility: null,
    nextAt: null,
    nextEndsAt: null,
    nextNote: "",
    googleEmail: null,
    hasCalendar: false,
  };
}
