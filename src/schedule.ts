import type { Block, CalendarPriority, Interruptibility, Person, Routines } from "./types.ts";

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

/** A block or timed calendar event as real instants. */
export type Span = {
  id: string;
  title: string;
  interruptibility: Interruptibility;
  /** The block's note. Empty when it has none, and always for calendar events. */
  note: string;
  /** A routine block, a one-off block for one date, or a calendar event. */
  kind: "routine" | "today" | "calendar";
  startMs: number;
  endMs: number;
};

export type DayRow =
  | { kind: "allday"; id: string; title: string }
  | {
      kind: "block";
      span: Span;
      /** Minutes into this day, cut off at midnight on both sides. */
      startMin: number;
      endMin: number;
      /** The clock times the block really starts and ends, which may fall on the day before or after. */
      startClock: number;
      endClock: number;
      /** The day's plan calls for this one right now. */
      now: boolean;
      /** Crosses another of the person's own blocks. */
      overlaps: boolean;
      /** Started the day before. */
      carried: boolean;
      /** Ends the day after. */
      nextDay: boolean;
    }
  | { kind: "open"; startMin: number; endMin: number; now: boolean };

export type DisplayedStatus = {
  message: string;
  interruptibility: Interruptibility;
  /** The note on the block showing. Empty for anything else. */
  note: string;
  /** A status set by hand, one of the person's blocks, a calendar event, or their default. */
  source: "status" | "block" | "calendar" | "default";
  fromCalendar: boolean;
  /** When the bar started showing this. */
  since: Date | null;
  /** The block or calendar event showing. Null for a status set by hand and for the default. */
  span: Span | null;
};

export type SchedulePerson = Pick<Person, "events" | "routines" | "calendarPriority">;

export type StatusPerson = SchedulePerson &
  Pick<
    Person,
    | "message"
    | "interruptibility"
    | "statusSetAt"
    | "statusExpiresAt"
    | "statusEndChosen"
    | "statusNote"
    | "defaultMessage"
    | "defaultInterruptibility"
    | "defaultDurationMinutes"
    | "nextMessage"
    | "nextInterruptibility"
    | "nextAt"
    | "nextEndsAt"
    | "nextNote"
  >;

type RRule = {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  byday: string[] | null;
  until: Date | null;
  count: number | null;
};

type ParsedEvent = {
  uid: string;
  title: string;
  allDay: boolean;
  start: Date;
  end: Date;
  timeZone: string;
  wall: { y: number; m: number; d: number; h: number; mi: number; s: number };
  endWall: { y: number; m: number; d: number } | null;
  rrule: RRule | null;
  exdates: Set<string>;
};

export type CalendarOccurrence = {
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  date: string | null;
  endDate: string | null;
  repeating: boolean;
};

export function localYmd(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseHm(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatMinutes(min: number, hour12: boolean): string {
  const clamped = ((Math.floor(min) % (24 * 60)) + 24 * 60) % (24 * 60);
  const h24 = Math.floor(clamped / 60);
  const m = clamped % 60;
  const mm = String(m).padStart(2, "0");
  if (!hour12) return `${h24}:${mm}`;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h = h24 % 12 || 12;
  return `${h}:${mm} ${suffix}`;
}

export function nextYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

export function prefersDarkInk(hex: string): boolean {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return false;
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const r = lin(parseInt(hex.slice(1, 3), 16) / 255);
  const g = lin(parseInt(hex.slice(3, 5), 16) / 255);
  const b = lin(parseInt(hex.slice(5, 7), 16) / 255);
  // Switch to dark ink once it is easier to read than white on this color.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.2;
}

export function isAllowedCalendarUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.hostname !== "calendar.google.com") return false;
  return url.pathname.includes("/calendar/ical/");
}

export function isAllowedCalendarRedirect(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  return url.hostname === "calendar.google.com" || url.hostname === "calendar.googleusercontent.com";
}

function localDay(now: Date, offset: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 0, 0, 0, 0);
}

function atMinutes(day: Date, minutes: number): number {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes, 0, 0).getTime();
}

export function isWeekend(day: Date): boolean {
  return day.getDay() === 0 || day.getDay() === 6;
}

export function routineFor(day: Date): keyof Routines {
  return isWeekend(day) ? "weekend" : "weekday";
}

/**
 * Everything timed on this person's days as real instants: the routine for each day,
 * one-off blocks on their date, and timed calendar events. All-day calendar events are left out;
 * they are listed on the day but never take over the bar.
 * Reaches back a week so an old hand-set status still ends at the first block after it.
 */
export function scheduledSpans(person: SchedulePerson, now: Date): Span[] {
  const spans: Span[] = [];
  for (let offset = -7; offset <= 1; offset += 1) {
    const day = localDay(now, offset);
    const ymd = localYmd(day);
    // A block changed for this date alone stands in for its routine block.
    const replaced = new Set(person.events.flatMap((event) => (event.source === "manual" && event.date === ymd && event.replaces ? [event.replaces] : [])));
    for (const block of person.routines[routineFor(day)]) {
      if (replaced.has(block.id)) continue;
      pushTimed(spans, day, block.id, block.text, block.interruptibility, "routine", block.startTime, block.endTime, block.note);
    }
    for (const event of person.events) {
      if (event.source !== "manual" || event.date !== ymd || event.allDay || !event.startTime || !event.endTime) continue;
      pushTimed(spans, day, event.id, event.title, event.interruptibility ?? "busy", "today", event.startTime, event.endTime, event.note);
    }
  }
  for (const event of person.events) {
    if (event.source !== "google" || event.allDay || !event.start || !event.end) continue;
    const startMs = Date.parse(event.start);
    const endMs = Date.parse(event.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    spans.push({ id: event.id, title: event.title, interruptibility: event.interruptibility ?? "busy", note: "", kind: "calendar", startMs, endMs });
  }
  return spans;
}

function pushTimed(
  spans: Span[],
  day: Date,
  id: string,
  title: string,
  interruptibility: Interruptibility,
  kind: Span["kind"],
  startTime: string,
  endTime: string,
  note: string | undefined,
): void {
  const startMin = parseHm(startTime);
  const endMin = parseHm(endTime);
  if (startMin === null || endMin === null || startMin === endMin || !title.trim()) return;
  spans.push({
    id,
    title,
    interruptibility,
    note: note?.trim() ?? "",
    kind,
    startMs: atMinutes(day, startMin),
    endMs: atMinutes(day, endMin > startMin ? endMin : endMin + 24 * 60),
  });
}

/** Among overlapping blocks from one source, the one that started most recently shows. */
function latestStarted(spans: Span[], at: number, calendar: boolean): Span | null {
  let best: Span | null = null;
  for (const span of spans) {
    if ((span.kind === "calendar") !== calendar) continue;
    if (at < span.startMs || at >= span.endMs) continue;
    if (!best || span.startMs >= best.startMs) best = span;
  }
  return best;
}

/** The block or calendar event the day calls for at this instant. The other source shows in the winner's gaps. */
export function scheduledAt(spans: Span[], priority: CalendarPriority, at: number): Span | null {
  const own = latestStarted(spans, at, false);
  const calendar = latestStarted(spans, at, true);
  return priority === "calendar" ? (calendar ?? own) : (own ?? calendar);
}

type HandSet = {
  message: string;
  interruptibility: Interruptibility;
  note: string;
  setMs: number;
  expiresMs: number | null;
  endChosen: boolean;
};

/** The hand-set status as of this instant. A planned Next that has come due counts, as the server will apply it on its next read. */
function handSetAt(person: StatusPerson, at: number): HandSet {
  const nextMessage = person.nextMessage?.trim() ?? "";
  const nextAt = nextMessage && person.nextAt ? Date.parse(person.nextAt) : Number.NaN;
  if (Number.isFinite(nextAt) && nextAt <= at) {
    const minutes = person.defaultDurationMinutes;
    const typedEnd = person.nextEndsAt ? Date.parse(person.nextEndsAt) : Number.NaN;
    if (Number.isFinite(typedEnd) && typedEnd > nextAt) {
      return {
        message: nextMessage,
        interruptibility: person.nextInterruptibility ?? "busy",
        note: person.nextNote ?? "",
        setMs: nextAt,
        expiresMs: typedEnd,
        endChosen: true,
      };
    }
    return {
      message: nextMessage,
      interruptibility: person.nextInterruptibility ?? "busy",
      note: person.nextNote ?? "",
      setMs: nextAt,
      expiresMs: minutes ? nextAt + minutes * 60_000 : null,
      endChosen: false,
    };
  }
  const expires = person.statusExpiresAt ? Date.parse(person.statusExpiresAt) : Number.NaN;
  return {
    message: person.message.trim(),
    interruptibility: person.interruptibility,
    note: person.statusNote ?? "",
    setMs: person.statusSetAt ? Date.parse(person.statusSetAt) : Number.NaN,
    expiresMs: Number.isFinite(expires) ? expires : null,
    endChosen: Boolean(person.statusEndChosen) && Number.isFinite(expires),
  };
}

function statusFrom(person: StatusPerson, spans: Span[], at: number): DisplayedStatus {
  const hand = handSetAt(person, at);
  const atDefault = hand.message === person.defaultMessage.trim() && hand.interruptibility === person.defaultInterruptibility;
  // With no timer running, the default is "nothing set by hand", so it never covers a block.
  let held = hand.message !== "" && (hand.expiresMs !== null ? at < hand.expiresMs : !atDefault);
  // A typed end holds over blocks and calendar events until then. Otherwise the next one to start ends it.
  if (held && !hand.endChosen) {
    held = !spans.some(
      (span) => span.startMs > hand.setMs && span.startMs <= at && scheduledAt(spans, person.calendarPriority, span.startMs) === span,
    );
  }
  if (held) {
    return {
      message: hand.message,
      interruptibility: hand.interruptibility,
      note: hand.note,
      source: "status",
      fromCalendar: false,
      since: Number.isFinite(hand.setMs) ? new Date(hand.setMs) : null,
      span: null,
    };
  }
  const span = scheduledAt(spans, person.calendarPriority, at);
  if (span) {
    return {
      message: span.title,
      interruptibility: span.interruptibility,
      note: span.note,
      source: span.kind === "calendar" ? "calendar" : "block",
      fromCalendar: span.kind === "calendar",
      since: new Date(span.startMs),
      span,
    };
  }
  let since = hand.expiresMs !== null && hand.expiresMs <= at ? hand.expiresMs : hand.setMs;
  if (!Number.isFinite(since) || since > at) since = Number.NEGATIVE_INFINITY;
  for (const other of spans) {
    if (other.endMs <= at && other.endMs > since) since = other.endMs;
  }
  return {
    message: person.defaultMessage,
    interruptibility: person.defaultInterruptibility,
    note: "",
    source: "default",
    fromCalendar: false,
    since: Number.isFinite(since) ? new Date(since) : null,
    span: null,
  };
}

/**
 * What the bar shows at `now`.
 * A status set by hand shows until its timer runs out or the next block starts, whichever is first.
 * When the person typed its end time, it shows until then, over any blocks.
 * Otherwise the day plays: the person's blocks and calendar events, then their default in the gaps.
 */
export function displayedStatus(person: StatusPerson, now: Date): DisplayedStatus {
  return statusFrom(person, scheduledSpans(person, now), now.getTime());
}

export type UpcomingChange = {
  message: string;
  interruptibility: Interruptibility;
  note: string;
  at: Date;
};

/** The next time the bar will show something else, through the end of tomorrow. */
export function upcomingChange(person: StatusPerson, now: Date): UpcomingChange | null {
  const nowMs = now.getTime();
  const spans = scheduledSpans(person, now);
  const current = statusFrom(person, spans, nowMs);
  const times = new Set<number>();
  const add = (ms: number) => {
    if (Number.isFinite(ms) && ms > nowMs) times.add(ms);
  };
  for (const span of spans) {
    add(span.startMs);
    add(span.endMs);
  }
  if (person.statusExpiresAt) add(Date.parse(person.statusExpiresAt));
  if (person.nextMessage && person.nextAt) {
    const nextAt = Date.parse(person.nextAt);
    add(nextAt);
    if (person.defaultDurationMinutes) add(nextAt + person.defaultDurationMinutes * 60_000);
    if (person.nextEndsAt) add(Date.parse(person.nextEndsAt));
  }
  for (const at of [...times].sort((a, b) => a - b)) {
    const then = statusFrom(person, spans, at);
    const message = then.message.trim();
    if (!message) continue;
    if (message === current.message.trim() && then.interruptibility === current.interruptibility && then.note === current.note) continue;
    return { message, interruptibility: then.interruptibility, note: then.note, at: new Date(at) };
  }
  return null;
}

const QUARTER_MS = 15 * 60_000;

/**
 * Round times for a status set by hand at `now`.
 * It starts on the quarter hour at or before now, or when a block or calendar event started since then,
 * so it never starts before something it is meant to cover. Its timer ends on the quarter hour at or after
 * now plus the timer, so it is never shorter than asked.
 */
export function handSetTimes(person: SchedulePerson, now: Date, minutes: number | null): { setAt: Date; expiresAt: Date | null } {
  const nowMs = now.getTime();
  let start = Math.floor(nowMs / QUARTER_MS) * QUARTER_MS;
  for (const span of scheduledSpans(person, now)) {
    if (span.startMs > start && span.startMs <= nowMs) start = span.startMs;
  }
  const expiresAt = minutes && minutes > 0 ? new Date(Math.ceil((nowMs + minutes * 60_000) / QUARTER_MS) * QUARTER_MS) : null;
  return { setAt: new Date(start), expiresAt };
}

export type Segment = {
  message: string;
  interruptibility: Interruptibility;
  note: string;
  start: Date;
  end: Date | null;
  /** Where it comes from, so it can be edited. */
  source: DisplayedStatus["source"];
  span: Span | null;
};

/**
 * The bar's statuses in order, from the start of today to the end of tomorrow, for swiping through.
 * Before the hand-set status was set, the day is shown as planned, without it.
 * `current` is the segment showing at `now`.
 */
export function timeline(person: StatusPerson, now: Date): { segments: Segment[]; current: number } {
  const dayStart = localDay(now, 0).getTime();
  const horizon = localDay(now, 2).getTime();
  const setMs = person.statusSetAt ? Date.parse(person.statusSetAt) : Number.NaN;
  const planned: StatusPerson = {
    ...person,
    message: person.defaultMessage,
    interruptibility: person.defaultInterruptibility,
    statusSetAt: null,
    statusExpiresAt: null,
    statusEndChosen: false,
    statusNote: "",
  };
  const segments: Segment[] = [];
  let t = dayStart;
  for (let step = 0; step < 80 && t < horizon; step += 1) {
    const before = Number.isFinite(setMs) && t < setMs;
    const who = before ? planned : person;
    const at = new Date(t);
    const shown = displayedStatus(who, at);
    let next = upcomingChange(who, at)?.at.getTime() ?? null;
    if (before && (next === null || next > setMs)) next = setMs;
    const last = segments[segments.length - 1];
    if (last && last.message === shown.message && last.interruptibility === shown.interruptibility && last.note === shown.note) {
      last.end = next === null ? null : new Date(next);
    } else {
      const start = segments.length === 0 && shown.since && shown.since.getTime() < t ? shown.since : at;
      segments.push({
        message: shown.message,
        interruptibility: shown.interruptibility,
        note: shown.note,
        start,
        end: next === null ? null : new Date(next),
        source: shown.source,
        span: shown.span,
      });
    }
    if (next === null || next <= t) break;
    t = next;
  }
  const nowMs = now.getTime();
  const current = Math.max(
    0,
    segments.findIndex((segment) => segment.start.getTime() <= nowMs && (segment.end === null || nowMs < segment.end.getTime())),
  );
  return { segments, current };
}

/** Blocks from one routine overlap when their times cross, including a block that runs past midnight. */
export function blocksOverlap(a: Block, b: Block): boolean {
  const range = (block: Block): [number, number] | null => {
    const start = parseHm(block.startTime);
    const end = parseHm(block.endTime);
    if (start === null || end === null || start === end) return null;
    return [start, end > start ? end : end + 24 * 60];
  };
  const first = range(a);
  const second = range(b);
  if (!first || !second) return false;
  return [-24 * 60, 0, 24 * 60].some((shift) => first[0] < second[1] + shift && second[0] + shift < first[1]);
}

const WINDOW_START = 7 * 60;
const WINDOW_END = 21 * 60;

function rowsFor(
  timed: Array<{
    span: Span;
    startMin: number;
    endMin: number;
    startClock: number;
    endClock: number;
    carried: boolean;
    nextDay: boolean;
    overlaps: boolean;
  }>,
  nowMin: number | null,
  current: Span | null,
): DayRow[] {
  const sorted = [...timed].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  let windowStart = WINDOW_START;
  let windowEnd = WINDOW_END;
  for (const item of sorted) {
    windowStart = Math.min(windowStart, item.startMin);
    windowEnd = Math.max(windowEnd, item.endMin);
  }
  const rows: DayRow[] = [];
  const open = (startMin: number, endMin: number) => {
    if (endMin - startMin < 10) return;
    rows.push({ kind: "open", startMin, endMin, now: !current && nowMin !== null && nowMin >= startMin && nowMin < endMin });
  };
  let cursor = windowStart;
  for (const item of sorted) {
    open(cursor, item.startMin);
    rows.push({ kind: "block", ...item, now: item.span === current });
    cursor = Math.max(cursor, item.endMin);
  }
  open(cursor, windowEnd);
  return rows;
}

/** Today as a list: all-day calendar items, each block and calendar event, and the open time between them. */
export function dayPlan(person: SchedulePerson, now: Date): DayRow[] {
  const dayStart = localDay(now, 0).getTime();
  const dayEnd = localDay(now, 1).getTime();
  const ymd = localYmd(now);
  const rows: DayRow[] = [];
  for (const event of person.events) {
    if (event.source !== "google" || !event.allDay || !event.date) continue;
    if (ymd >= event.date && ymd < (event.endDate ?? nextYmd(event.date))) rows.push({ kind: "allday", id: event.id, title: event.title });
  }
  const spans = scheduledSpans(person, now);
  const today = spans.filter((span) => span.endMs > dayStart && span.startMs < dayEnd);
  const minute = (ms: number) => Math.round((Math.min(Math.max(ms, dayStart), dayEnd) - dayStart) / 60_000);
  const clock = (ms: number) => new Date(ms).getHours() * 60 + new Date(ms).getMinutes();
  const timed = today.map((span) => ({
    span,
    startMin: minute(span.startMs),
    endMin: minute(span.endMs),
    startClock: clock(span.startMs),
    endClock: clock(span.endMs),
    carried: span.startMs < dayStart,
    nextDay: span.endMs > dayEnd,
    overlaps:
      span.kind !== "calendar" &&
      today.some((other) => other !== span && other.kind !== "calendar" && other.startMs < span.endMs && span.startMs < other.endMs),
  }));
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return [...rows, ...rowsFor(timed, nowMin, scheduledAt(spans, person.calendarPriority, now.getTime()))];
}

/** One routine as a list, in the same shape as today's plan. */
export function routinePlan(blocks: Block[]): DayRow[] {
  const timed = [];
  for (const block of blocks) {
    const startMin = parseHm(block.startTime);
    const endMin = parseHm(block.endTime);
    if (startMin === null || endMin === null || startMin === endMin) continue;
    const nextDay = endMin < startMin;
    timed.push({
      span: {
        id: block.id,
        title: block.text,
        interruptibility: block.interruptibility,
        note: block.note ?? "",
        kind: "routine" as const,
        startMs: startMin * 60_000,
        endMs: (nextDay ? endMin + 24 * 60 : endMin) * 60_000,
      },
      startMin,
      endMin: nextDay ? 24 * 60 : endMin,
      startClock: startMin,
      endClock: endMin,
      carried: false,
      nextDay,
      overlaps: blocks.some((other) => other !== block && blocksOverlap(block, other)),
    });
  }
  return rowsFor(timed, null, null);
}

export function occurrencesFromIcs(ics: string, rangeStart: Date, rangeEnd: Date): CalendarOccurrence[] {
  const events = parseIcs(ics);
  const occurrences: CalendarOccurrence[] = [];
  const seen = new Set<string>();

  for (const event of events) {
    for (const occurrence of expandEvent(event, rangeStart, rangeEnd)) {
      const key = `${occurrence.allDay ? occurrence.date : occurrence.start.toISOString()}|${occurrence.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      occurrences.push(occurrence);
    }
  }

  occurrences.sort((a, b) => a.start.getTime() - b.start.getTime());
  return occurrences.slice(0, 80);
}

function expandEvent(event: ParsedEvent, rangeStart: Date, rangeEnd: Date): CalendarOccurrence[] {
  if (!event.rrule) {
    if (event.end <= rangeStart || event.start >= rangeEnd) return [];
    return [toOccurrence(event, event.start, event.end, false)];
  }

  const out: CalendarOccurrence[] = [];
  const duration = Math.max(0, event.end.getTime() - event.start.getTime());
  let emitted = 0;
  let guard = 0;
  let y = event.wall.y;
  let m = event.wall.m;
  let d = event.wall.d;
  const limit = rangeEnd.getTime() + 36 * 60 * 60 * 1000;

  while (guard < 20000 && emitted < (event.rrule.count ?? 100000)) {
    guard += 1;
    const ymd = { y, m, d, wd: weekdayFromYmd(y, m, d) };
    const start = event.allDay
      ? new Date(Date.UTC(y, m - 1, d))
      : zonedWallTimeToUtc(y, m, d, event.wall.h, event.wall.mi, event.wall.s, event.timeZone);
    if (start.getTime() > limit && compareYmd(ymd, event.wall) > 0) break;

    if (compareYmd(ymd, event.wall) >= 0 && ruleMatches(event, ymd)) {
      if (event.rrule.until && start > event.rrule.until) break;
      emitted += 1;
      const end = event.allDay
        ? new Date(Date.UTC(y, m - 1, d) + duration)
        : new Date(start.getTime() + duration);
      const key = event.allDay ? `date:${ymdKey(y, m, d)}` : instantKey(start);
      if (!event.exdates.has(key) && end > rangeStart && start < rangeEnd) {
        out.push(toOccurrence(event, start, end, true));
      }
    }

    const next = new Date(Date.UTC(y, m - 1, d));
    next.setUTCDate(next.getUTCDate() + 1);
    y = next.getUTCFullYear();
    m = next.getUTCMonth() + 1;
    d = next.getUTCDate();
  }

  return out;
}

function toOccurrence(event: ParsedEvent, start: Date, end: Date, repeating: boolean): CalendarOccurrence {
  if (event.allDay) {
    const date = utcYmd(start);
    const endDate = utcYmd(end);
    return {
      title: event.title,
      start,
      end,
      allDay: true,
      date,
      endDate: endDate === date ? nextYmd(date) : endDate,
      repeating,
    };
  }
  return { title: event.title, start, end, allDay: false, date: null, endDate: null, repeating };
}

function utcYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function ruleMatches(event: ParsedEvent, day: { y: number; m: number; d: number; wd: string }): boolean {
  const rule = event.rrule;
  if (!rule) return false;
  const start = event.wall;
  if (rule.freq === "DAILY") {
    return daysBetween(start, day) % rule.interval === 0;
  }
  if (rule.freq === "WEEKLY") {
    const allowed = (rule.byday ?? [weekdayFromYmd(start.y, start.m, start.d)]).map(dayCode);
    if (!allowed.includes(day.wd)) return false;
    const weeks = weekNumber(day.y, day.m, day.d) - weekNumber(start.y, start.m, start.d);
    return weeks >= 0 && weeks % rule.interval === 0;
  }
  if (rule.freq === "MONTHLY") {
    const months = day.y * 12 + (day.m - 1) - (start.y * 12 + (start.m - 1));
    if (months < 0 || months % rule.interval !== 0) return false;
    if (!rule.byday || rule.byday.length === 0) return day.d === start.d;
    return rule.byday.some((token) => monthlyTokenMatches(token, day));
  }
  const years = day.y - start.y;
  if (years < 0 || years % rule.interval !== 0) return false;
  return day.m === start.m && day.d === start.d;
}

function monthlyTokenMatches(token: string, day: { y: number; m: number; d: number; wd: string }): boolean {
  const match = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(token.toUpperCase());
  if (!match) return false;
  const code = match[2];
  if (!match[1]) return day.wd === code;
  const n = Number(match[1]);
  return nthWeekday(day.y, day.m, code, n) === day.d;
}

function nthWeekday(y: number, m: number, code: string, n: number): number | null {
  const target = WEEKDAYS.indexOf(code as (typeof WEEKDAYS)[number]);
  if (target < 0) return null;
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (n > 0) {
    const firstWd = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const day = 1 + ((target - firstWd + 7) % 7) + (n - 1) * 7;
    return day > dim ? null : day;
  }
  if (n === -1) {
    const lastWd = new Date(Date.UTC(y, m - 1, dim)).getUTCDay();
    return dim - ((lastWd - target + 7) % 7);
  }
  return null;
}

function daysBetween(
  start: { y: number; m: number; d: number },
  day: { y: number; m: number; d: number },
): number {
  const a = Date.UTC(start.y, start.m - 1, start.d);
  const b = Date.UTC(day.y, day.m - 1, day.d);
  return Math.round((b - a) / 86400000);
}

function weekNumber(y: number, m: number, d: number): number {
  const days = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  return Math.floor((days + 4) / 7);
}

function weekdayFromYmd(y: number, m: number, d: number): string {
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? "MO";
}

function ymdKey(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function compareYmd(
  a: { y: number; m: number; d: number },
  b: { y: number; m: number; d: number },
): number {
  return ymdKey(a.y, a.m, a.d).localeCompare(ymdKey(b.y, b.m, b.d));
}

function dayCode(token: string): string {
  const match = /(SU|MO|TU|WE|TH|FR|SA)$/.exec(token.toUpperCase());
  return match?.[1] ?? token;
}

function instantKey(date: Date): string {
  return new Date(Math.round(date.getTime() / 1000) * 1000).toISOString();
}

export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  if (timeZone === "UTC") return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = wallAsUtc - timeZoneOffsetMs(wallAsUtc, timeZone);
  utc = wallAsUtc - timeZoneOffsetMs(utc, timeZone);
  return new Date(utc);
}

function timeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  let hour = Number(map.hour);
  let day = Number(map.day);
  if (hour === 24) {
    hour = 0;
    day += 1;
  }
  const asUtc = Date.UTC(Number(map.year), Number(map.month) - 1, day, hour, Number(map.minute), Number(map.second));
  return asUtc - utcMs;
}

function parseIcs(ics: string): ParsedEvent[] {
  const unfolded = ics.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "");
  const chunks = unfolded.split("BEGIN:VEVENT").slice(1);
  const events: ParsedEvent[] = [];
  for (const chunk of chunks.slice(0, 5000)) {
    const body = chunk.split("END:VEVENT")[0] ?? "";
    const parsed = parseEvent(body);
    if (parsed) events.push(parsed);
  }
  return events;
}

function parseEvent(body: string): ParsedEvent | null {
  const fields = new Map<string, { params: Record<string, string>; values: string[] }>();
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    const parsed = parseLine(line);
    if (!parsed) continue;
    const current = fields.get(parsed.name) ?? { params: parsed.params, values: [] };
    if (parsed.name === "DTSTART" || parsed.name === "DTEND" || parsed.name === "RRULE") current.params = parsed.params;
    current.values.push(parsed.value);
    fields.set(parsed.name, current);
  }

  const status = fields.get("STATUS")?.values[0]?.toUpperCase();
  if (status === "CANCELLED") return null;
  const dtStart = fields.get("DTSTART");
  if (!dtStart) return null;
  const start = parseIcsDate(dtStart.values[0] ?? "", dtStart.params);
  if (!start) return null;

  let end = fields.get("DTEND") ? parseIcsDate(fields.get("DTEND")?.values[0] ?? "", fields.get("DTEND")?.params ?? {}) : null;
  const duration = fields.get("DURATION")?.values[0] ? parseDuration(fields.get("DURATION")?.values[0] ?? "") : null;
  if (!end && duration !== null) {
    end = {
      date: new Date(start.date.getTime() + duration),
      allDay: start.allDay,
      wall: addDurationToWall(start.wall, duration, start.allDay),
      timeZone: start.timeZone,
    };
  }
  if (!end) {
    const fallback = start.allDay ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
    end = {
      date: new Date(start.date.getTime() + fallback),
      allDay: start.allDay,
      wall: addDurationToWall(start.wall, fallback, start.allDay),
      timeZone: start.timeZone,
    };
  }

  const summary = fields.get("SUMMARY")?.values[0] ?? "";
  const title = unescapeText(summary).replace(/\s+/g, " ").trim() || "(No title)";
  const rrule = fields.get("RRULE")?.values[0] ? parseRrule(fields.get("RRULE")?.values[0] ?? "") : null;
  const exdates = new Set<string>();
  for (const value of fields.get("EXDATE")?.values ?? []) {
    for (const piece of value.split(",")) {
      const parsed = parseIcsDate(piece.trim(), fields.get("EXDATE")?.params ?? {});
      if (!parsed) continue;
      exdates.add(parsed.allDay ? `date:${ymdKey(parsed.wall.y, parsed.wall.m, parsed.wall.d)}` : instantKey(parsed.date));
    }
  }

  return {
    uid: fields.get("UID")?.values[0] ?? `${title}:${start.date.toISOString()}`,
    title,
    allDay: start.allDay,
    start: start.date,
    end: end.date,
    timeZone: start.timeZone,
    wall: start.wall,
    endWall: end.wall,
    rrule,
    exdates,
  };
}

function addDurationToWall(
  wall: { y: number; m: number; d: number; h: number; mi: number; s: number },
  durationMs: number,
  allDay: boolean,
): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  if (allDay) {
    const days = Math.max(1, Math.round(durationMs / 86400000));
    const next = new Date(Date.UTC(wall.y, wall.m - 1, wall.d + days));
    return { y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: next.getUTCDate(), h: 0, mi: 0, s: 0 };
  }
  const utc = Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s) + durationMs;
  const next = new Date(utc);
  return {
    y: next.getUTCFullYear(),
    m: next.getUTCMonth() + 1,
    d: next.getUTCDate(),
    h: next.getUTCHours(),
    mi: next.getUTCMinutes(),
    s: next.getUTCSeconds(),
  };
}

function parseLine(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const idx = line.indexOf(":");
  if (idx < 0) return null;
  const left = line.slice(0, idx);
  const value = line.slice(idx + 1);
  const [nameRaw, ...paramParts] = left.split(";");
  const params: Record<string, string> = {};
  for (const part of paramParts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    params[part.slice(0, eq).toUpperCase()] = unquote(part.slice(eq + 1));
  }
  return { name: (nameRaw ?? "").toUpperCase(), params, value };
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value;
}

function unescapeText(value: string): string {
  return value.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function parseIcsDate(
  value: string,
  params: Record<string, string>,
): { date: Date; allDay: boolean; timeZone: string; wall: { y: number; m: number; d: number; h: number; mi: number; s: number } } | null {
  const raw = value.trim();
  if (!raw) return null;
  if (/^\d{8}$/.test(raw) || params.VALUE === "DATE") {
    const y = Number(raw.slice(0, 4));
    const m = Number(raw.slice(4, 6));
    const d = Number(raw.slice(6, 8));
    if (!y || !m || !d) return null;
    return { date: new Date(Date.UTC(y, m - 1, d)), allDay: true, timeZone: "UTC", wall: { y, m, d, h: 0, mi: 0, s: 0 } };
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(raw);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const mi = Number(match[5]);
  const s = Number(match[6]);
  const zulu = Boolean(match[7]);
  const timeZone = zulu ? "UTC" : params.TZID || "UTC";
  try {
    const date = zonedWallTimeToUtc(y, m, d, h, mi, s, timeZone);
    return { date, allDay: false, timeZone, wall: { y, m, d, h, mi, s } };
  } catch {
    return {
      date: new Date(Date.UTC(y, m - 1, d, h, mi, s)),
      allDay: false,
      timeZone: "UTC",
      wall: { y, m, d, h, mi, s },
    };
  }
}

function parseDuration(value: string): number | null {
  const match = /^([+-])?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const days = Number(match[2] || 0);
  const hours = Number(match[3] || 0);
  const mins = Number(match[4] || 0);
  const secs = Number(match[5] || 0);
  return sign * (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
}

function parseRrule(value: string): RRule | null {
  const parts: Record<string, string> = {};
  for (const bit of value.split(";")) {
    const eq = bit.indexOf("=");
    if (eq < 0) continue;
    parts[bit.slice(0, eq).toUpperCase()] = bit.slice(eq + 1);
  }
  const freq = parts.FREQ;
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return null;
  let until: Date | null = null;
  if (parts.UNTIL) {
    const parsed = parseIcsDate(parts.UNTIL, parts.UNTIL.endsWith("Z") ? {} : {});
    until = parsed?.date ?? null;
  }
  const count = parts.COUNT ? Number(parts.COUNT) : null;
  const interval = Math.max(1, Number(parts.INTERVAL || 1));
  return {
    freq,
    interval: Number.isFinite(interval) ? interval : 1,
    byday: parts.BYDAY ? parts.BYDAY.split(",").filter(Boolean) : null,
    until,
    count: count && Number.isFinite(count) ? count : null,
  };
}
