import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  blocksOverlap,
  dayPlan,
  displayedStatus,
  handSetTimes,
  routinePlan,
  timeline,
  prefersDarkInk,
  upcomingChange,
  isAllowedCalendarRedirect,
  isAllowedCalendarUrl,
  occurrencesFromIcs,
  zonedWallTimeToUtc,
} from "../src/schedule.ts";
import type { StatusPerson } from "../src/schedule.ts";
import type { Block, DayEvent } from "../src/types.ts";

// A Tuesday.
const now = new Date(2026, 11, 8, 18, 0, 0);
const at = (hours: number, minutes = 0, day = 8) => new Date(2026, 11, day, hours, minutes, 0);

function block(id: string, text: string, startTime: string, endTime: string, interruptibility: Block["interruptibility"] = "busy"): Block {
  return { id, text, interruptibility, startTime, endTime };
}

function oneOff(id: string, title: string, startTime: string, endTime: string, date = "2026-12-08"): DayEvent {
  return { id, title, allDay: false, interruptibility: "busy", source: "manual", date, endDate: null, startTime, endTime, start: null, end: null };
}

function calendar(id: string, title: string, start: Date, end: Date): DayEvent {
  return {
    id,
    title,
    allDay: false,
    interruptibility: null,
    source: "google",
    date: null,
    endDate: null,
    startTime: null,
    endTime: null,
    start: start.toISOString(),
    end: end.toISOString(),
  };
}

function person(overrides: Partial<StatusPerson> = {}): StatusPerson {
  return {
    message: "Open",
    interruptibility: "available",
    statusSetAt: at(8).toISOString(),
    statusExpiresAt: null,
    statusEndChosen: false,
    statusNote: "",
    defaultMessage: "Open",
    defaultInterruptibility: "available",
    defaultDurationMinutes: 60,
    nextMessage: null,
    nextInterruptibility: null,
    nextAt: null,
    nextEndsAt: null,
    nextNote: "",
    events: [],
    routines: { weekday: [], weekend: [] },
    calendarPriority: "calendar",
    ...overrides,
  };
}

function handSet(message: string, setAt: Date, expiresAt: Date | null): Partial<StatusPerson> {
  return { message, interruptibility: "busy", statusSetAt: setAt.toISOString(), statusExpiresAt: expiresAt?.toISOString() ?? null };
}

describe("block notes", () => {
  it("show with their block, now and next, and keep apart two blocks with the same words", () => {
    const plan = person({
      ...handSet("Open", at(8), null),
      message: "Open",
      interruptibility: "available",
      routines: {
        weekday: [
          { ...block("a", "Working", "17:00", "18:30"), note: "Door closed" },
          { ...block("b", "Working", "18:30", "19:00"), note: "Door open" },
        ],
        weekend: [],
      },
      events: [{ ...oneOff("c", "Dinner", "19:00", "20:00"), note: "At Grandma's" }],
    });
    const shown = displayedStatus(plan, now);
    assert.equal(shown.message, "Working");
    assert.equal(shown.note, "Door closed");
    const next = upcomingChange(plan, now);
    assert.equal(next?.message, "Working");
    assert.equal(next?.note, "Door open");
    assert.deepEqual(next?.at, at(18, 30));
    const { segments, current } = timeline(plan, now);
    assert.deepEqual(segments.slice(current, current + 3).map((item) => item.note), ["Door closed", "Door open", "At Grandma's"]);
  });

  it("show a status set by hand with its own note, and a planned Next with its note", () => {
    const busy = person({
      ...handSet("On a call", at(17, 45), at(18, 30)),
      statusNote: "Back soon",
      nextMessage: "Driving",
      nextInterruptibility: "busy",
      nextAt: at(18, 30).toISOString(),
      nextNote: "Text me",
      routines: { weekday: [{ ...block("a", "Working", "17:00", "18:30"), note: "Door closed" }], weekend: [] },
    });
    assert.equal(displayedStatus(busy, now).note, "Back soon");
    const next = upcomingChange(busy, now);
    assert.equal(next?.message, "Driving");
    assert.equal(next?.note, "Text me");
    assert.equal(displayedStatus(person(), now).note, "");
  });
});

describe("bar ink", () => {
  it("keeps light text on deep colors and dark text on the brighter palette", () => {
    assert.equal(prefersDarkInk("#1a4a58"), false);
    assert.equal(prefersDarkInk("#3ea2b1"), true);
    assert.equal(prefersDarkInk("#d29d22"), true);
  });
});

describe("a day of blocks", () => {
  const workday = person({
    routines: {
      weekday: [block("w", "Working", "09:00", "17:00"), block("d", "Dinner", "18:30", "19:30", "available")],
      weekend: [block("s", "Sleeping in", "07:00", "10:00", "dnd")],
    },
  });

  it("plays the weekday routine and shows the default in the gaps", () => {
    const morning = displayedStatus(workday, at(10));
    assert.equal(morning.message, "Working");
    assert.equal(morning.source, "block");
    assert.equal(morning.since?.getTime(), at(9).getTime());

    const gap = displayedStatus(workday, now);
    assert.equal(gap.message, "Open");
    assert.equal(gap.interruptibility, "available");
    assert.equal(gap.source, "default");
    assert.equal(gap.since?.getTime(), at(17).getTime());

    const next = upcomingChange(workday, now);
    assert.equal(next?.message, "Dinner");
    assert.equal(next?.at.getTime(), at(18, 30).getTime());
  });

  it("uses the weekend routine on Saturday and Sunday", () => {
    assert.equal(displayedStatus(workday, at(9, 30, 12)).message, "Sleeping in");
    assert.equal(displayedStatus(workday, at(9, 30, 13)).message, "Sleeping in");
    assert.equal(displayedStatus(workday, at(9, 30, 14)).message, "Working");
  });

  it("adds a block for one date on top of the routine", () => {
    const withDentist = { ...workday, events: [oneOff("x", "Dentist", "14:00", "15:00")] };
    assert.equal(displayedStatus(withDentist, at(14, 30)).message, "Dentist");
    assert.equal(displayedStatus(withDentist, at(15, 30)).message, "Working");
    assert.equal(displayedStatus(withDentist, at(14, 30, 9)).message, "Working");
  });

  it("lets a block changed for one date stand in for its routine block on that date only", () => {
    const changed = { ...oneOff("x", "Working from home", "10:00", "16:00"), interruptibility: "available" as const, replaces: "w" };
    const shifted = { ...workday, events: [changed] };
    assert.equal(displayedStatus(shifted, at(9, 30)).message, "Open");
    assert.equal(displayedStatus(shifted, at(12)).message, "Working from home");
    assert.equal(displayedStatus(shifted, at(16, 30)).message, "Open");
    assert.equal(displayedStatus(shifted, at(12, 0, 9)).message, "Working");
    assert.deepEqual(
      dayPlan(shifted, at(12)).flatMap((row) => (row.kind === "block" ? [row.span.title] : [])),
      ["Working from home", "Dinner"],
    );
  });

  it("says which block or calendar event each part of the day comes from", () => {
    const busy = { ...workday, events: [calendar("g", "Budget", at(20), at(21))] };
    const { segments, current } = timeline(busy, now);
    const ahead = segments.slice(current, current + 4).map((segment) => [segment.message, segment.source, segment.span?.id ?? null]);
    assert.deepEqual(ahead, [
      ["Open", "default", null],
      ["Dinner", "block", "d"],
      ["Open", "default", null],
      ["Budget", "calendar", "g"],
    ]);
  });

  it("shows the block that started later where two overlap, then returns to the earlier one", () => {
    const overlapping = person({ routines: { weekday: [block("a", "Project", "09:00", "12:00"), block("b", "Standup", "10:00", "10:30")], weekend: [] } });
    assert.equal(displayedStatus(overlapping, at(9, 30)).message, "Project");
    assert.equal(displayedStatus(overlapping, at(10, 15)).message, "Standup");
    assert.equal(displayedStatus(overlapping, at(11)).message, "Project");
    const rows = dayPlan(overlapping, at(10, 15));
    const blocks = rows.filter((row) => row.kind === "block");
    assert.deepEqual(
      blocks.map((row) => (row.kind === "block" ? [row.span.title, row.overlaps, row.now] : null)),
      [
        ["Project", true, false],
        ["Standup", true, true],
      ],
    );
  });

  it("runs a block past midnight when its end is before its start", () => {
    const sleeper = person({ routines: { weekday: [block("z", "Asleep", "22:00", "06:00", "dnd")], weekend: [] } });
    assert.equal(displayedStatus(sleeper, at(23)).message, "Asleep");
    assert.equal(displayedStatus(sleeper, at(2, 0, 9)).message, "Asleep");
    assert.equal(displayedStatus(sleeper, at(7, 0, 9)).message, "Open");
    const rows = dayPlan(sleeper, at(2, 0, 9)).filter((row) => row.kind === "block");
    assert.deepEqual(
      rows.map((row) => (row.kind === "block" ? [row.startMin, row.endMin, row.carried, row.nextDay, row.now] : null)),
      [
        [0, 360, true, false, true],
        [1320, 1440, false, true, false],
      ],
    );
  });

  it("plans another date with its own one-day blocks and that day's routine", () => {
    const planned = {
      ...workday,
      events: [oneOff("t", "Dentist", "10:00", "11:00", "2026-12-09"), oneOff("s", "Hike", "08:00", "12:00", "2026-12-12")],
    };
    const tomorrow = dayPlan(planned, at(18, 0, 9));
    assert.deepEqual(
      tomorrow.flatMap((row) => (row.kind === "block" ? [row.span.title] : [])),
      ["Working", "Dentist", "Dinner"],
    );
    const saturday = dayPlan(planned, at(18, 0, 12));
    assert.deepEqual(
      saturday.flatMap((row) => (row.kind === "block" ? [row.span.title] : [])),
      ["Sleeping in", "Hike"],
    );
  });

  it("lists today with the open time between blocks", () => {
    const rows = dayPlan(workday, now);
    assert.deepEqual(
      rows.map((row) => (row.kind === "open" ? `open ${row.startMin}-${row.endMin}${row.now ? " now" : ""}` : row.kind === "block" ? row.span.title : row.title)),
      ["open 420-540", "Working", "open 1020-1110 now", "Dinner", "open 1170-1260"],
    );
  });

  it("lists a routine the same way and marks blocks that overlap", () => {
    const rows = routinePlan([block("b", "Calls", "15:00", "16:30"), block("a", "Client work", "09:30", "12:00"), block("c", "Email", "16:00", "17:00")]);
    assert.deepEqual(
      rows.map((row) => (row.kind === "open" ? `open ${row.startMin}-${row.endMin}` : row.kind === "block" ? `${row.span.title}${row.overlaps ? " overlaps" : ""}` : "")),
      ["open 420-570", "Client work", "open 720-900", "Calls overlaps", "Email overlaps", "open 1020-1260"],
    );
    assert.equal(blocksOverlap(block("n", "Asleep", "22:00", "06:00"), block("m", "Run", "05:30", "06:30")), true);
    assert.equal(blocksOverlap(block("n", "Asleep", "22:00", "06:00"), block("m", "Run", "06:00", "07:00")), false);
  });
});

describe("calendar and blocks", () => {
  const both = person({
    routines: { weekday: [block("w", "Working", "09:00", "17:00")], weekend: [] },
    events: [calendar("g", "Budget", at(10), at(11)), calendar("h", "School play", at(17, 30), at(18, 30))],
  });

  it("shows the calendar event over a block when the calendar wins", () => {
    const during = displayedStatus(both, at(10, 30));
    assert.equal(during.message, "Budget");
    assert.equal(during.interruptibility, "busy");
    assert.equal(during.fromCalendar, true);
    assert.equal(displayedStatus(both, at(11, 30)).message, "Working");
  });

  it("shows the block over a calendar event when the person's blocks win", () => {
    const mine = { ...both, calendarPriority: "blocks" as const };
    assert.equal(displayedStatus(mine, at(10, 30)).message, "Working");
    // The calendar still shows where the blocks leave a gap.
    assert.equal(displayedStatus(mine, now).message, "School play");
  });

  it("lists all-day calendar items without letting them take the bar", () => {
    const allDay: DayEvent = {
      id: "ad",
      title: "Trash day",
      allDay: true,
      interruptibility: null,
      source: "google",
      date: "2026-12-08",
      endDate: "2026-12-09",
      startTime: null,
      endTime: null,
      start: null,
      end: null,
    };
    const withAllDay = person({ events: [allDay] });
    assert.equal(displayedStatus(withAllDay, now).message, "Open");
    assert.deepEqual(dayPlan(withAllDay, now)[0], { kind: "allday", id: "ad", title: "Trash day" });
  });
});

describe("a status set by hand", () => {
  const dinner = { weekday: [block("d", "Dinner", "18:30", "19:30", "available")], weekend: [] };

  it("shows until its timer runs out", () => {
    const onCall = person(handSet("On a call", at(17, 50), at(18, 50)));
    const shown = displayedStatus(onCall, now);
    assert.equal(shown.message, "On a call");
    assert.equal(shown.source, "status");
    assert.equal(shown.since?.getTime(), at(17, 50).getTime());
    const next = upcomingChange(onCall, now);
    assert.equal(next?.message, "Open");
    assert.equal(next?.at.getTime(), at(18, 50).getTime());
    assert.equal(displayedStatus(onCall, at(18, 55)).message, "Open");
  });

  it("ends early when the next block starts", () => {
    const onCall = person({ ...handSet("On a call", at(17, 50), at(18, 50)), routines: dinner });
    assert.equal(displayedStatus(onCall, now).message, "On a call");
    const next = upcomingChange(onCall, now);
    assert.equal(next?.message, "Dinner");
    assert.equal(next?.at.getTime(), at(18, 30).getTime());
    assert.equal(displayedStatus(onCall, at(18, 40)).message, "Dinner");
  });

  it("covers a block that is already running, which comes back when the timer ends", () => {
    const working = { weekday: [block("w", "Working", "09:00", "19:00")], weekend: [] };
    const onCall = person({ ...handSet("On a call", at(17, 50), at(18, 50)), routines: working });
    assert.equal(displayedStatus(onCall, now).message, "On a call");
    assert.equal(upcomingChange(onCall, now)?.message, "Working");
    assert.equal(displayedStatus(onCall, at(18, 55)).message, "Working");
  });

  it("waits for the next block when there is no timer", () => {
    const out = person({ ...handSet("Out", at(12), null), defaultDurationMinutes: null, routines: dinner });
    assert.equal(displayedStatus(out, now).message, "Out");
    assert.equal(upcomingChange(out, now)?.message, "Dinner");
    assert.equal(displayedStatus(out, at(20)).message, "Open");
  });

  it("lets the default cover a block only while a timer is running", () => {
    const working = { weekday: [block("w", "Working", "09:00", "19:00")], weekend: [] };
    const open = { message: "Open", interruptibility: "available" as const, statusSetAt: at(17, 50).toISOString() };
    assert.equal(displayedStatus(person({ ...open, statusExpiresAt: at(18, 50).toISOString(), routines: working }), now).message, "Open");
    assert.equal(displayedStatus(person({ ...open, statusExpiresAt: null, routines: working }), now).message, "Working");
  });

  it("is not ended by a block that loses to the calendar", () => {
    const busy = person({
      ...handSet("On a call", at(17, 50), at(18, 50)),
      routines: { weekday: [block("e", "Email", "18:10", "18:40")], weekend: [] },
      events: [calendar("g", "School play", at(17), at(19))],
    });
    assert.equal(displayedStatus(busy, at(18, 20)).message, "On a call");
    assert.equal(displayedStatus({ ...busy, calendarPriority: "blocks" }, at(18, 20)).message, "Email");
  });

  it("counts a planned Next once its time has come", () => {
    const planned = person({
      ...handSet("On a call", at(17, 50), null),
      defaultDurationMinutes: 60,
      nextMessage: "Asleep",
      nextInterruptibility: "dnd",
      nextAt: at(22, 30).toISOString(),
    });
    const next = upcomingChange(planned, now);
    assert.equal(next?.message, "Asleep");
    assert.equal(next?.interruptibility, "dnd");
    assert.equal(next?.at.getTime(), at(22, 30).getTime());
    const later = displayedStatus(planned, at(22, 45));
    assert.equal(later.message, "Asleep");
    assert.equal(later.source, "status");
    assert.equal(displayedStatus(planned, at(23, 45)).message, "Open");
  });

  it("holds over blocks until a typed end", () => {
    const working = { weekday: [block("w", "Working", "09:00", "19:00"), block("d", "Dinner", "18:30", "19:30", "available")], weekend: [] };
    const typed = person({ ...handSet("On a call", at(17, 50), at(19)), statusEndChosen: true, routines: working });
    assert.equal(displayedStatus(typed, at(18, 40)).message, "On a call");
    const next = upcomingChange(typed, now);
    assert.equal(next?.message, "Dinner");
    assert.equal(next?.at.getTime(), at(19).getTime());
    assert.equal(displayedStatus(typed, at(19, 5)).message, "Dinner");
    // The same end from the timer gives way to the block.
    assert.equal(displayedStatus({ ...typed, statusEndChosen: false }, at(18, 40)).message, "Dinner");
  });

  it("holds a planned Next over blocks until its typed end", () => {
    const planned = person({
      routines: { weekday: [block("d", "Dinner", "17:15", "19:00", "available")], weekend: [] },
      nextMessage: "Delectable",
      nextInterruptibility: "busy",
      nextAt: at(17).toISOString(),
      nextEndsAt: at(17, 30).toISOString(),
    });
    assert.equal(displayedStatus(planned, at(17, 20)).message, "Delectable");
    assert.equal(displayedStatus(planned, at(17, 35)).message, "Dinner");
    assert.equal(upcomingChange(planned, at(17, 10))?.at.getTime(), at(17, 30).getTime());
  });

  it("lays the day out in order for swiping, with the planned day before a status set by hand", () => {
    const day = person({
      ...handSet("On a call", at(17, 50), at(18, 20)),
      routines: { weekday: [block("w", "Working", "09:00", "17:00"), block("d", "Dinner", "18:30", "19:30", "available")], weekend: [] },
    });
    const { segments, current } = timeline(day, now);
    const today = segments.filter((segment) => segment.start.getTime() < at(0, 0, 9).getTime());
    assert.deepEqual(
      today.map((segment) => segment.message),
      ["Open", "Working", "Open", "On a call", "Open", "Dinner", "Open"],
    );
    assert.equal(segments[current]?.message, "On a call");
    assert.equal(segments[current]?.start.getTime(), at(17, 50).getTime());
    assert.equal(segments[current]?.end?.getTime(), at(18, 20).getTime());
    assert.equal(segments[current + 1]?.message, "Open");
    assert.equal(segments[current + 2]?.message, "Dinner");
    assert.equal(segments[current - 1]?.end?.getTime(), at(17, 50).getTime());
  });

  it("rounds a status set by hand to quarter hours, without starting before something it covers", () => {
    const plain = handSetTimes(person(), at(22, 26), 60);
    assert.equal(plain.setAt.getTime(), at(22, 15).getTime());
    assert.equal(plain.expiresAt?.getTime(), at(23, 30).getTime());
    assert.equal(handSetTimes(person(), at(22, 30), 60).expiresAt?.getTime(), at(23, 30).getTime());
    assert.equal(handSetTimes(person(), at(22, 26), null).expiresAt, null);
    const meeting = person({ events: [calendar("g", "Call", at(22, 20), at(23, 0))] });
    assert.equal(handSetTimes(meeting, at(22, 26), 60).setAt.getTime(), at(22, 20).getTime());
  });

  it("has nothing next on an empty day", () => {
    assert.equal(upcomingChange(person(), now), null);
  });
});

describe("calendar links", () => {
  it("accepts a Google secret iCal address and rejects other hosts", () => {
    assert.equal(
      isAllowedCalendarUrl("https://calendar.google.com/calendar/ical/sue%40gmail.com/private-abc/basic.ics"),
      true,
    );
    assert.equal(isAllowedCalendarUrl("http://calendar.google.com/calendar/ical/a/private-abc/basic.ics"), false);
    assert.equal(isAllowedCalendarUrl("https://evil.example/calendar/ical/a/private-abc/basic.ics"), false);
    assert.equal(isAllowedCalendarUrl("https://user:pass@calendar.google.com/calendar/ical/a/private-abc/basic.ics"), false);
    assert.equal(isAllowedCalendarUrl("https://calendar.google.com/calendar/render"), false);
    assert.equal(isAllowedCalendarRedirect("https://calendar.googleusercontent.com/calendar/ical/abc"), true);
  });
});

describe("ics", () => {
  it("reads a New York wall time as UTC", () => {
    const utc = zonedWallTimeToUtc(2026, 12, 8, 10, 0, 0, "America/New_York");
    assert.equal(utc.toISOString(), "2026-12-08T15:00:00.000Z");
    const summer = zonedWallTimeToUtc(2026, 7, 8, 10, 0, 0, "America/New_York");
    assert.equal(summer.toISOString(), "2026-07-08T14:00:00.000Z");
  });

  it("unfolds lines and expands a weekly Tuesday", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:tue@household",
      "DTSTART;TZID=America/New_York:20260106T090000",
      "DTEND;TZID=America/New_York:20260106T093000",
      "RRULE:FREQ=WEEKLY;BYDAY=TU",
      "SUMMARY:Tuesday stand",
      " up",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\n");
    const hits = occurrencesFromIcs(ics, new Date("2026-12-08T00:00:00.000Z"), new Date("2026-12-09T00:00:00.000Z"));
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.title, "Tuesday standup");
    assert.equal(hits[0]?.start.toISOString(), "2026-12-08T14:00:00.000Z");
    assert.equal(hits[0]?.repeating, true);
  });

  it("keeps every other week on interval 2 and honors count", () => {
    const weekly = [
      "BEGIN:VEVENT",
      "DTSTART;TZID=America/New_York:20260106T090000",
      "DTEND;TZID=America/New_York:20260106T100000",
      "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU",
      "SUMMARY:Biweekly",
      "END:VEVENT",
    ].join("\n");
    const aroundNextWeek = occurrencesFromIcs(
      weekly,
      new Date("2026-01-13T00:00:00.000Z"),
      new Date("2026-01-14T00:00:00.000Z"),
    );
    const twoWeeks = occurrencesFromIcs(weekly, new Date("2026-01-20T00:00:00.000Z"), new Date("2026-01-21T00:00:00.000Z"));
    assert.equal(aroundNextWeek.length, 0);
    assert.equal(twoWeeks.length, 1);

    const daily = [
      "BEGIN:VEVENT",
      "DTSTART:20261201T150000Z",
      "DTEND:20261201T160000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
      "SUMMARY:Three days",
      "END:VEVENT",
    ].join("\n");
    const counted = occurrencesFromIcs(daily, new Date("2026-12-01T00:00:00.000Z"), new Date("2026-12-10T00:00:00.000Z"));
    assert.deepEqual(
      counted.map((item) => item.start.toISOString().slice(0, 10)),
      ["2026-12-01", "2026-12-02", "2026-12-03"],
    );
  });

  it("keeps all-day events on their calendar date", () => {
    const ics = [
      "BEGIN:VEVENT",
      "DTSTART;VALUE=DATE:20261208",
      "DTEND;VALUE=DATE:20261209",
      "SUMMARY:School holiday",
      "END:VEVENT",
    ].join("\n");
    const hits = occurrencesFromIcs(ics, new Date("2026-12-07T00:00:00.000Z"), new Date("2026-12-10T00:00:00.000Z"));
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.allDay, true);
    assert.equal(hits[0]?.date, "2026-12-08");
    assert.equal(hits[0]?.endDate, "2026-12-09");
  });
});
