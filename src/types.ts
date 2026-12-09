export const INTERRUPT_ORDER = ["available", "busy", "dnd"] as const;

export type Interruptibility = (typeof INTERRUPT_ORDER)[number];

export type EventSource = "example" | "manual" | "google";

export type Gradient = {
  from: string;
  to: string;
};

export type Background = {
  color: string;
  image: string | null;
  gradient: Gradient | null;
};

export type Preset = {
  id: string;
  label: string;
  message: string;
  interruptibility: Interruptibility;
};

/**
 * A block on someone's day.
 * Examples are wall-clock samples (startTime/endTime) shown every day and labeled in the UI.
 * Manual blocks are a household member's plan for `date`.
 * Google blocks are instants from a pasted iCal link, or all-day dates.
 */
export type DayEvent = {
  id: string;
  title: string;
  allDay: boolean;
  interruptibility: Interruptibility | null;
  source: EventSource;
  date: string | null;
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
  start: string | null;
  end: string | null;
};

export type Person = {
  id: string;
  name: string;
  message: string;
  interruptibility: Interruptibility;
  followCalendar: boolean;
  /** When false, only this person can change their message and interruptibility. */
  allowOthersToSetStatus: boolean;
  /** When false, this person's bar shows only the current status. Everyone sees this choice. */
  showNext: boolean;
  background: Background;
  presets: Preset[];
  events: DayEvent[];
  examplesCleared: boolean;
  calendarConnected: boolean;
  calendarError: string | null;
  calendarLoadedAt: string | null;
  updatedAt: string | null;
  /** When the current message and interruptibility were set. */
  statusSetAt: string | null;
  /** When a timed status should fall back to the default. Null means it stays. */
  statusExpiresAt: string | null;
  defaultMessage: string;
  defaultInterruptibility: Interruptibility;
  /** Minutes until the status returns to the default. Null means no automatic revert. */
  defaultDurationMinutes: number | null;
  /** Planned status shown on the Next half until nextAt. */
  nextMessage: string | null;
  nextInterruptibility: Interruptibility | null;
  nextAt: string | null;
  /** Gmail address linked to this person. Tokens stay on the server. */
  googleEmail: string | null;
  hasCalendar: boolean;
  hasPhotos: boolean;
};

/** What the server writes. Secrets never go out on the API. */
export type StoredPerson = Omit<Person, "calendarConnected" | "hasCalendar" | "hasPhotos"> & {
  calendarUrl: string;
  googleSub: string | null;
  googleRefreshToken: string | null;
  googleAccessToken: string | null;
  googleAccessTokenExpiresAt: string | null;
  /** Space-separated scopes Google granted. */
  googleScopes: string;
  photosPickerSessionId: string | null;
};

export type StoredHousehold = {
  version: 1;
  revision: number;
  people: StoredPerson[];
  /** Bar order for each Google account (sub). Not the order other people see. */
  viewerOrders: Record<string, string[]>;
  /**
   * Backgrounds a Google account wants to see instead of what that person chose.
   * Keyed by Google sub, then person id. Not part of the shared household.
   */
  viewerBackgrounds: Record<string, Record<string, Background>>;
};

export type Household = {
  revision: number;
  people: Person[];
};

export const PERSON_IDS = ["patrick", "sue", "person-3", "person-4"] as const;

export type PersonId = (typeof PERSON_IDS)[number];
