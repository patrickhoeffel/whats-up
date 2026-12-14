export const INTERRUPT_ORDER = ["available", "busy", "dnd"] as const;

export type Interruptibility = (typeof INTERRUPT_ORDER)[number];

export type EventSource = "manual" | "google";

export type Background = {
  color: string;
  image: string | null;
  /** File name the photo came from, shown on setup. Missing for photos saved before names were kept. */
  imageName?: string | null;
};

/** How many presets one person can keep. */
export const MAX_PRESETS = 12;

export type Preset = {
  id: string;
  text: string;
  interruptibility: Interruptibility;
};

/**
 * A block that repeats on every day of its routine.
 * Times are wall-clock. An end at or before the start means the block ends the next day.
 */
export type Block = {
  id: string;
  text: string;
  interruptibility: Interruptibility;
  startTime: string;
  endTime: string;
  /** Shown at the bottom of the bar while this block is on it. */
  note?: string;
};

/** Shown under a block's time on the bar. */
export const MAX_NOTE = 200;

/** One day plan for Monday to Friday and one for Saturday and Sunday. */
export type Routines = {
  weekday: Block[];
  weekend: Block[];
};

/** Which one shows while a calendar event and one of the person's own blocks overlap. */
export type CalendarPriority = "calendar" | "blocks";

/**
 * A one-off block on someone's day.
 * Manual blocks are a household member's plan for `date` only (startTime/endTime).
 * Google blocks are instants from that person's calendar, or all-day dates.
 * A Google block's availability is null until the person picks one, and then busy is no longer assumed.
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
  /** A note on a manual block, shown at the bottom of the bar. Calendar events have none. */
  note?: string;
  /** On a manual block: the routine block it stands in for on its date. That routine block does not play that day. */
  replaces?: string;
};

export type Person = {
  id: string;
  name: string;
  message: string;
  interruptibility: Interruptibility;
  calendarPriority: CalendarPriority;
  /** When false, this person's bar shows only the current status. Everyone sees this choice. */
  showNext: boolean;
  /** People who may not see this person's status or day. Only sent to the person themselves. */
  hiddenFrom: string[];
  /** Set on a bar the viewer may not see: the person hid from them. */
  hidden?: boolean;
  background: Background;
  presets: Preset[];
  events: DayEvent[];
  routines: Routines;
  calendarConnected: boolean;
  calendarError: string | null;
  calendarLoadedAt: string | null;
  updatedAt: string | null;
  /** When the hand-set message and interruptibility were set. */
  statusSetAt: string | null;
  /** When a hand-set status gives way to the day's blocks. Null means it waits for the next block. */
  statusExpiresAt: string | null;
  /** True when the person typed that end time. The status then holds over blocks until it. */
  statusEndChosen: boolean;
  /** A note on the hand-set status, shown at the bottom of the bar. Empty when there is none. */
  statusNote: string;
  /** Shown in the gaps between blocks. */
  defaultMessage: string;
  defaultInterruptibility: Interruptibility;
  /** Minutes a hand-set status lasts. Null means it lasts until the next block starts. */
  defaultDurationMinutes: number | null;
  /** Planned status shown on the Next half until nextAt. */
  nextMessage: string | null;
  nextInterruptibility: Interruptibility | null;
  nextAt: string | null;
  /** A typed end for Next. Null means Next follows the timer and gives way to the next block. */
  nextEndsAt: string | null;
  /** A note on the planned Next. It moves to the status when Next starts. */
  nextNote: string;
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
