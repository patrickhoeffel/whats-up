import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAgenda,
  displayedStatus,
  prefersDarkInk,
  upcomingChange,
  isAllowedCalendarRedirect,
  isAllowedCalendarUrl,
  occurrencesFromIcs,
  zonedWallTimeToUtc,
} from "../src/schedule.ts";
import type { DayEvent, Person } from "../src/types.ts";

const now = new Date(2026, 11, 8, 18, 0, 0);

function example(id: string, title: string, startTime: string, endTime: string): DayEvent {
  return {
    id,
    title,
    allDay: false,
    interruptibility: "busy",
    source: "example",
    date: null,
    endDate: null,
    startTime,
    endTime,
    start: null,
    end: null,
  };
}

describe("bar ink", () => {
  it("keeps light text on deep colors and dark text on the brighter palette", () => {
    assert.equal(prefersDarkInk("#1a4a58"), false);
    assert.equal(prefersDarkInk("#3ea2b1"), true);
    assert.equal(prefersDarkInk("#d29d22"), true);
  });
});

describe("day agenda", () => {
  it("shows example blocks and the open gap between them", () => {
    const items = buildAgenda(
      [example("a", "Client work, door closed", "09:30", "12:00"), example("b", "Calls", "15:00", "16:30")],
      now,
    );
    assert.deepEqual(
      items.map((item) => (item.kind === "open" ? `open ${item.startMin}-${item.endMin}${item.now ? " now" : ""}` : item.event.title)),
      ["open 420-570", "Client work, door closed", "open 720-900", "Calls", "open 990-1260 now"],
    );
    const firstEvent = items.find((item) => item.kind === "event");
    assert.equal(firstEvent?.kind === "event" && firstEvent.event.source, "example");
  });

  it("does not let sample blocks drive the status", () => {
    const person = {
      message: "In the basement office",
      interruptibility: "busy" as const,
      followCalendar: true,
      events: [example("a", "Standup", "17:00", "19:00")],
    };
    const display = displayedStatus(person, now);
    assert.equal(display.fromCalendar, false);
    assert.equal(display.message, "In the basement office");
  });

  it("shows a loaded calendar event only when follow is on", () => {
    const events: DayEvent[] = [
      {
        id: "g1",
        title: "Budget",
        allDay: false,
        interruptibility: null,
        source: "google",
        date: null,
        endDate: null,
        startTime: null,
        endTime: null,
        start: new Date(2026, 11, 8, 17, 30).toISOString(),
        end: new Date(2026, 11, 8, 18, 30).toISOString(),
      },
    ];
    const base: Pick<Person, "message" | "interruptibility" | "followCalendar" | "events"> = {
      message: "At my desk",
      interruptibility: "available",
      followCalendar: false,
      events,
    };
    assert.equal(displayedStatus(base, now).message, "At my desk");
    assert.equal(displayedStatus({ ...base, followCalendar: true }, now).message, "Budget");
    assert.equal(displayedStatus({ ...base, followCalendar: true }, now).interruptibility, "busy");
  });

  it("picks the soonest real next change and ignores example blocks", () => {
    const base = {
      message: "On a call",
      interruptibility: "busy" as const,
      followCalendar: false,
      events: [example("a", "Standup", "19:00", "19:30")],
      statusExpiresAt: new Date(2026, 11, 8, 19, 0).toISOString(),
      defaultMessage: "Open",
      defaultInterruptibility: "available" as const,
    };
    const fallback = upcomingChange(base, now);
    assert.equal(fallback?.message, "Open");
    assert.equal(fallback?.interruptibility, "available");
    assert.equal(fallback?.at.toISOString(), new Date(2026, 11, 8, 19, 0).toISOString());

    const manual = upcomingChange(
      {
        ...base,
        statusExpiresAt: null,
        events: [
          example("a", "Standup", "19:00", "19:30"),
          {
            id: "m1",
            title: "Dinner",
            allDay: false,
            interruptibility: "available",
            source: "manual",
            date: "2026-12-08",
            endDate: null,
            startTime: "18:30",
            endTime: "19:30",
            start: null,
            end: null,
          },
        ],
      },
      now,
    );
    assert.equal(manual?.message, "Dinner");
    assert.equal(manual?.at.getHours(), 18);
    assert.equal(manual?.at.getMinutes(), 30);

    const googleLater = upcomingChange(
      {
        ...base,
        statusExpiresAt: null,
        followCalendar: true,
        message: "At my desk",
        interruptibility: "available",
        events: [
          {
            id: "g1",
            title: "Budget",
            allDay: false,
            interruptibility: null,
            source: "google",
            date: null,
            endDate: null,
            startTime: null,
            endTime: null,
            start: new Date(2026, 11, 8, 19, 15).toISOString(),
            end: new Date(2026, 11, 8, 20, 0).toISOString(),
          },
        ],
      },
      now,
    );
    assert.equal(googleLater?.message, "Budget");
    assert.equal(
      upcomingChange({ ...base, statusExpiresAt: null, followCalendar: false, events: googleLater ? base.events : [] }, now),
      null,
    );
    const ignored = upcomingChange(
      {
        message: "At my desk",
        interruptibility: "available" as const,
        followCalendar: false,
        events: [
          {
            id: "g1",
            title: "Budget",
            allDay: false,
            interruptibility: null,
            source: "google" as const,
            date: null,
            endDate: null,
            startTime: null,
            endTime: null,
            start: new Date(2026, 11, 8, 19, 15).toISOString(),
            end: new Date(2026, 11, 8, 20, 0).toISOString(),
          },
        ],
        statusExpiresAt: null,
        defaultMessage: "Open",
        defaultInterruptibility: "available" as const,
      },
      now,
    );
    assert.equal(ignored, null);
    assert.equal(upcomingChange({ ...base, statusExpiresAt: null, events: [] }, now), null);
    const planned = upcomingChange(
      {
        ...base,
        statusExpiresAt: null,
        events: [],
        nextMessage: "Asleep",
        nextInterruptibility: "dnd",
        nextAt: new Date(2026, 11, 8, 22, 30).toISOString(),
      },
      now,
    );
    assert.equal(planned?.message, "Asleep");
    assert.equal(planned?.interruptibility, "dnd");
    assert.equal(planned?.at.getHours(), 22);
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
