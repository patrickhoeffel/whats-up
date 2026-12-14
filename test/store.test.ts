import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { backgroundField, createStore, eventField, keepCalendarChoices, routinesField, selectStoreKind } from "../src/store.ts";
import type { DayEvent } from "../src/types.ts";

const dirs: string[] = [];

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-"));
  dirs.push(dir);
  return path.join(dir, "household.json");
}

describe("store selection", () => {
  it("uses the local file unless Firebase credentials or Cloud Run are configured", () => {
    assert.equal(selectStoreKind({}), "file");
    assert.equal(selectStoreKind({ DATA_STORE: "file", K_SERVICE: "whats-up" }), "file");
    assert.equal(selectStoreKind({ DATA_STORE: "firestore" }), "firestore");
    assert.equal(selectStoreKind({ FIREBASE_SERVICE_ACCOUNT: "{\"project_id\":\"example\"}" }), "firestore");
    assert.equal(selectStoreKind({ GOOGLE_APPLICATION_CREDENTIALS: "/tmp/key.json" }), "firestore");
    assert.equal(selectStoreKind({ K_SERVICE: "whats-up" }), "firestore");
    assert.throws(() => selectStoreKind({ DATA_STORE: "sqlite" }), /DATA_STORE/);
  });
});

describe("household file", () => {
  it("seeds four people and keeps edits in the file", async () => {
    const file = tempFile();
    const store = createStore(file);
    const first = await store.getPublic();
    assert.deepEqual(
      first.people.map((person) => person.name),
      ["Pat", "Sue", "Jon", "Sam"],
    );
    assert.ok(first.people.every((person) => person.showNext));
    assert.ok(first.people.every((person) => person.events.length === 0));
    assert.ok(first.people.every((person) => person.routines.weekday.length === 0 && person.routines.weekend.length === 0));
    assert.ok(first.people.every((person) => person.calendarPriority === "calendar" && person.defaultDurationMinutes === 60));
    assert.equal(JSON.stringify(first).includes("calendarUrl"), false);
    assert.equal(JSON.stringify(first).includes("googleRefreshToken"), false);

    const updated = await store.update((data) => {
      const sue = data.people.find((person) => person.id === "sue");
      if (!sue) throw new Error("missing Sue");
      sue.message = "Upstairs";
      sue.calendarUrl = "https://calendar.google.com/calendar/ical/sue/private-SECRET/basic.ics";
    });
    assert.equal(updated.people.find((person) => person.id === "sue")?.message, "Upstairs");
    assert.equal(updated.people.find((person) => person.id === "sue")?.calendarConnected, true);
    assert.equal(JSON.stringify(updated).includes("SECRET"), false);
    const reopened = await createStore(file).getPublic();
    assert.equal(reopened.people.find((person) => person.id === "sue")?.message, "Upstairs");
    assert.equal(reopened.revision, updated.revision);
    assert.equal(store.kind, "file");
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<{ background: Record<string, unknown> }> };
    kept.people[0].background = { color: "#1a4a58", image: null, gradient: { from: "#1a4a58", to: "#7eb8c9" } };
    fs.writeFileSync(file, JSON.stringify(kept));
    const preserved = await createStore(file).getPublic();
    assert.deepEqual(preserved.people[0]?.background, { color: "#1a4a58", image: null, imageName: null });
    assert.deepEqual(backgroundField({ color: "#1A4A58", image: null, imageName: "old.jpg" }), { color: "#1a4a58", image: null, imageName: null });
    assert.deepEqual(backgroundField({ color: "#1a4a58", image: "stored", imageName: "C:\\Users\\pat\\Lake day.jpg" }), {
      color: "#1a4a58",
      image: "stored",
      imageName: "Lake day.jpg",
    });
    assert.equal(backgroundField({ color: "#1a4a58", image: "stored" })?.imageName, null);
    await store.update((data) => {
      const sue = data.people.find((person) => person.id === "sue");
      if (!sue) throw new Error("missing Sue");
      sue.googleRefreshToken = "refresh-SECRET";
      sue.googleEmail = "sue@gmail.com";
      sue.googleScopes = "openid https://www.googleapis.com/auth/calendar.readonly";
    });
    const pub = await store.getPublic();
    const sue = pub.people.find((person) => person.id === "sue");
    assert.equal(sue?.googleEmail, "sue@gmail.com");
    assert.equal(sue?.hasCalendar, true);
    assert.equal(JSON.stringify(pub).includes("refresh-SECRET"), false);
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<{ showNext?: boolean }> };
    delete raw.people[1]?.showNext;
    fs.writeFileSync(file, JSON.stringify(raw));
    const keptDefault = await createStore(file).getPublic();
    assert.equal(keptDefault.people[1]?.showNext, true);
  });
});

describe("routines", () => {
  const working = { id: "w", text: "Working", interruptibility: "busy", startTime: "09:00", endTime: "17:00" };

  it("accepts a day of blocks, including overlaps and a block that runs past midnight", () => {
    const routines = routinesField({
      weekday: [working, { ...working, id: "s", text: "Standup", startTime: "10:00", endTime: "10:30" }],
      weekend: [{ id: "z", text: "Asleep", interruptibility: "dnd", startTime: "22:00", endTime: "06:00" }],
    });
    assert.deepEqual(routines?.weekday.map((block) => block.text), ["Working", "Standup"]);
    assert.equal(routines?.weekend[0]?.endTime, "06:00");
  });

  it("keeps a block's note, tidied and capped, and drops a blank one", () => {
    const routines = routinesField({
      weekday: [{ ...working, note: "  Bring the\nlaptop  " }, { ...working, id: "s", startTime: "10:00", endTime: "10:30", note: "   " }],
      weekend: [{ ...working, id: "z", note: "x".repeat(300) }],
    });
    assert.equal(routines?.weekday[0]?.note, "Bring the laptop");
    assert.equal("note" in (routines?.weekday[1] ?? {}), false);
    assert.equal(routines?.weekend[0]?.note?.length, 200);
  });

  it("keeps a note on a one-day block but not on a calendar event", () => {
    const base = { id: "e1", title: "Dentist", allDay: false, interruptibility: "busy", date: "2026-12-08", endDate: null, startTime: "09:00", endTime: "10:00", start: null, end: null };
    assert.equal(eventField({ ...base, source: "manual", note: "Bring the insurance card" }, false)?.note, "Bring the insurance card");
    assert.equal(eventField({ ...base, source: "google", note: "Copied from somewhere" }, true)?.note, undefined);
  });

  it("keeps which routine block a one-day block stands in for, only on a one-day block", () => {
    const base = { id: "e1", title: "Dentist", allDay: false, interruptibility: "busy", date: "2026-12-08", endDate: null, startTime: "09:00", endTime: "10:00", start: null, end: null };
    assert.equal(eventField({ ...base, source: "manual", replaces: "w1" }, false)?.replaces, "w1");
    assert.equal(eventField({ ...base, source: "manual", replaces: "not an id!" }, false)?.replaces, undefined);
    assert.equal(eventField({ ...base, source: "google", replaces: "w1" }, true)?.replaces, undefined);
  });

  it("keeps the availability picked for a calendar event when the calendar loads again", () => {
    const event = (id: string, title: string, start: string, interruptibility: DayEvent["interruptibility"]): DayEvent => ({
      id,
      title,
      allDay: false,
      interruptibility,
      source: "google",
      date: null,
      endDate: null,
      startTime: null,
      endTime: null,
      start,
      end: start.replace("T15", "T16"),
    });
    const before = [event("g1", "Budget", "2026-12-08T15:00:00.000Z", "available"), event("g2", "Standup", "2026-12-09T15:00:00.000Z", null)];
    // Ids move when the calendar loads again, so the same title and times are the same event.
    const fresh = [event("g7", "Budget", "2026-12-08T15:00:00.000Z", null), event("g8", "Budget", "2026-12-10T15:00:00.000Z", null), event("g9", "Standup", "2026-12-09T15:00:00.000Z", null)];
    assert.deepEqual(
      keepCalendarChoices(before, fresh).map((item) => [item.id, item.interruptibility]),
      [
        ["g7", "available"],
        ["g8", null],
        ["g9", null],
      ],
    );
  });

  it("rejects a block with no words, a bad time, no length, or a repeated id", () => {
    assert.equal(routinesField({ weekday: [{ ...working, text: " " }], weekend: [] }), null);
    assert.equal(routinesField({ weekday: [{ ...working, startTime: "25:00" }], weekend: [] }), null);
    assert.equal(routinesField({ weekday: [{ ...working, endTime: "09:00" }], weekend: [] }), null);
    assert.equal(routinesField({ weekday: [working, working], weekend: [] }), null);
    assert.equal(routinesField({ weekday: [working] }), null);
  });

  it("brings an older record forward with empty routines, a 60 minute timer, and no example blocks", async () => {
    const file = tempFile();
    await createStore(file).getPublic();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<Record<string, unknown>> };
    const old = raw.people[0];
    delete old.routines;
    delete old.calendarPriority;
    old.defaultDurationMinutes = null;
    old.followCalendar = true;
    old.examplesCleared = false;
    old.events = [
      { id: "e", title: "School run", allDay: false, interruptibility: null, source: "example", date: null, endDate: null, startTime: "08:00", endTime: "08:30", start: null, end: null },
      { id: "m", title: "Dentist", allDay: false, interruptibility: "busy", source: "manual", date: "2026-12-08", endDate: null, startTime: "14:00", endTime: "15:00", start: null, end: null },
    ];
    fs.writeFileSync(file, JSON.stringify(raw));
    const person = (await createStore(file).getPublic()).people[0];
    assert.deepEqual(person?.routines, { weekday: [], weekend: [] });
    assert.equal(person?.calendarPriority, "calendar");
    assert.equal(person?.defaultDurationMinutes, 60);
    assert.deepEqual(person?.events.map((event) => event.title), ["Dentist"]);
  });
});

describe("presets", () => {
  it("keeps up to twelve presets and refuses a thirteenth", async () => {
    const file = tempFile();
    await createStore(file).getPublic();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<{ presets: unknown[] }> };
    const preset = (n: number) => ({ id: `p${n}`, text: `Preset ${n}`, interruptibility: "busy" });
    raw.people[0].presets = Array.from({ length: 12 }, (_, n) => preset(n));
    fs.writeFileSync(file, JSON.stringify(raw));
    assert.equal((await createStore(file).getPublic()).people[0]?.presets.length, 12);
    raw.people[0].presets = Array.from({ length: 13 }, (_, n) => preset(n));
    fs.writeFileSync(file, JSON.stringify(raw));
    await assert.rejects(createStore(file).getPublic(), /Presets are invalid/);
  });
});
