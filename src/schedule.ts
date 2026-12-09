import type { DayEvent, Interruptibility, Person } from "./types.ts";

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

export type NormalizedEvent = {
  id: string;
  title: string;
  source: DayEvent["source"];
  interruptibility: Interruptibility | null;
  allDay: boolean;
  startMin: number;
  endMin: number;
};

export type AgendaItem =
  | { kind: "allday"; event: NormalizedEvent }
  | { kind: "event"; event: NormalizedEvent; now: boolean }
  | { kind: "open"; startMin: number; endMin: number; now: boolean };

export type DisplayedStatus = {
  message: string;
  interruptibility: Interruptibility;
  fromCalendar: boolean;
};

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

function startOfLocalDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

export function eventsForLocalDay(events: DayEvent[], now: Date): NormalizedEvent[] {
  const ymd = localYmd(now);
  const dayStart = startOfLocalDay(now).getTime();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  const out: NormalizedEvent[] = [];

  for (const event of events) {
    if (event.source === "example" || event.source === "manual") {
      if (event.source === "manual" && event.date !== ymd) continue;
      if (event.allDay) {
        out.push(normalize(event, 0, 24 * 60, true));
        continue;
      }
      if (!event.startTime || !event.endTime) continue;
      const startMin = parseHm(event.startTime);
      const endMin = parseHm(event.endTime);
      if (startMin === null || endMin === null || endMin <= startMin) continue;
      out.push(normalize(event, startMin, endMin, false));
      continue;
    }

    if (event.allDay && event.date) {
      const endDate = event.endDate ?? nextYmd(event.date);
      if (ymd >= event.date && ymd < endDate) out.push(normalize(event, 0, 24 * 60, true));
      continue;
    }

    if (!event.start || !event.end) continue;
    const start = new Date(event.start).getTime();
    const end = new Date(event.end).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= dayStart || start >= dayEnd) continue;
    const startMin = Math.max(0, Math.round((start - dayStart) / 60000));
    const endMin = Math.min(24 * 60, Math.round((end - dayStart) / 60000));
    if (endMin <= startMin) continue;
    out.push(normalize(event, startMin, endMin, false));
  }

  return out;
}

function normalize(event: DayEvent, startMin: number, endMin: number, allDay: boolean): NormalizedEvent {
  return {
    id: event.id,
    title: event.title,
    source: event.source,
    interruptibility: event.interruptibility,
    allDay,
    startMin,
    endMin,
  };
}

export function buildAgenda(events: DayEvent[], now: Date): AgendaItem[] {
  const normalized = eventsForLocalDay(events, now);
  const allDay = normalized.filter((event) => event.allDay);
  const timed = normalized
    .filter((event) => !event.allDay)
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  if (allDay.length === 0 && timed.length === 0) return [];

  const nowMin = now.getHours() * 60 + now.getMinutes();
  let windowStart = 7 * 60;
  let windowEnd = 21 * 60;
  for (const event of timed) {
    windowStart = Math.min(windowStart, event.startMin);
    windowEnd = Math.max(windowEnd, event.endMin);
  }

  const items: AgendaItem[] = allDay.map((event) => ({ kind: "allday", event }));
  let cursor = windowStart;
  for (const event of timed) {
    const start = Math.max(event.startMin, windowStart);
    const end = Math.min(event.endMin, windowEnd);
    if (start > cursor) {
      items.push({
        kind: "open",
        startMin: cursor,
        endMin: start,
        now: nowMin >= cursor && nowMin < start,
      });
    }
    items.push({
      kind: "event",
      event,
      now: nowMin >= event.startMin && nowMin < event.endMin,
    });
    cursor = Math.max(cursor, end);
  }
  if (cursor < windowEnd) {
    items.push({
      kind: "open",
      startMin: cursor,
      endMin: windowEnd,
      now: nowMin >= cursor && nowMin < windowEnd,
    });
  }

  return items.filter((item) => item.kind !== "open" || item.endMin - item.startMin >= 10);
}

export function currentCalendarEvent(events: DayEvent[], now: Date): NormalizedEvent | null {
  const nowMin = now.getHours() * 60 + now.getMinutes();
  for (const event of eventsForLocalDay(events, now)) {
    if (event.source !== "google") continue;
    if (event.allDay || (nowMin >= event.startMin && nowMin < event.endMin)) return event;
  }
  return null;
}

export function displayedStatus(
  person: Pick<Person, "message" | "interruptibility" | "followCalendar" | "events">,
  now: Date,
): DisplayedStatus {
  if (person.followCalendar) {
    const current = currentCalendarEvent(person.events, now);
    if (current) {
      return {
        message: current.title,
        interruptibility: current.interruptibility ?? "busy",
        fromCalendar: true,
      };
    }
  }
  return {
    message: person.message,
    interruptibility: person.interruptibility,
    fromCalendar: false,
  };
}

export type UpcomingChange = {
  message: string;
  interruptibility: Interruptibility;
  at: Date;
};

/**
 * The soonest real change after now.
 * A timed status falls back to that person's default.
 * With calendar follow on, the next Google event today (or the return to the saved status when the current one ends) counts.
 * A block that person added for later today counts. Example blocks never do.
 */
export function upcomingChange(
  person: Pick<
    Person,
    | "message"
    | "interruptibility"
    | "followCalendar"
    | "events"
    | "statusExpiresAt"
    | "defaultMessage"
    | "defaultInterruptibility"
  > & {
    nextMessage?: string | null;
    nextInterruptibility?: Interruptibility | null;
    nextAt?: string | null;
  },
  now: Date,
): UpcomingChange | null {
  const display = displayedStatus(person, now);
  const nowMs = now.getTime();
  if (person.nextMessage && person.nextAt) {
    const at = Date.parse(person.nextAt);
    const message = person.nextMessage.trim();
    if (message && Number.isFinite(at) && at > nowMs) {
      return { message, interruptibility: person.nextInterruptibility ?? "busy", at: new Date(at) };
    }
  }
  const candidates: UpcomingChange[] = [];
  const nowMin = now.getHours() * 60 + now.getMinutes();

    if (!display.fromCalendar && person.statusExpiresAt) {
    const at = Date.parse(person.statusExpiresAt);
    consider(candidates, display, person.defaultMessage, person.defaultInterruptibility, at, nowMs);
  }

  const today = eventsForLocalDay(person.events, now).filter((event) => event.source !== "example" && !event.allDay);
  if (person.followCalendar) {
    const google = today.filter((event) => event.source === "google");
    const current = google.find((event) => nowMin >= event.startMin && nowMin < event.endMin);
    const later = google.filter((event) => event.startMin > nowMin).sort((a, b) => a.startMin - b.startMin);
    if (current) {
      const continuing = google.find(
        (event) => event.id !== current.id && event.startMin <= current.endMin && event.endMin > current.endMin,
      );
      const at = atMinute(now, current.endMin).getTime();
      if (continuing) consider(candidates, display, continuing.title, continuing.interruptibility ?? "busy", at, nowMs);
      else consider(candidates, display, person.message, person.interruptibility, at, nowMs);
    }
    const next = later[0];
    if (next && (!current || next.startMin < current.endMin)) {
      consider(candidates, display, next.title, next.interruptibility ?? "busy", atMinute(now, next.startMin).getTime(), nowMs);
    }
  }

  for (const event of today.filter((event) => event.source === "manual" && event.startMin > nowMin)) {
    consider(
      candidates,
      display,
      event.title,
      event.interruptibility ?? person.interruptibility,
      atMinute(now, event.startMin).getTime(),
      nowMs,
    );
  }

  candidates.sort((a, b) => a.at.getTime() - b.at.getTime());
  return candidates[0] ?? null;
}

function consider(
  candidates: UpcomingChange[],
  display: DisplayedStatus,
  message: string,
  interruptibility: Interruptibility,
  at: number,
  nowMs: number,
): void {
  const trimmed = message.trim();
  if (!trimmed || !Number.isFinite(at) || at <= nowMs) return;
  if (trimmed === display.message.trim() && interruptibility === display.interruptibility) return;
  candidates.push({ message: trimmed, interruptibility, at: new Date(at) });
}

function atMinute(now: Date, minute: number): Date {
  const at = new Date(now);
  at.setHours(0, 0, 0, 0);
  at.setMinutes(minute);
  return at;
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
