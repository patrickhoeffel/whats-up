import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createHouseholdServer } from "../src/server.ts";
import { createStore, presetField } from "../src/store.ts";
import { applyDueNext, revertExpiredStatuses, snapQuarter } from "../src/status.ts";
import type { StoredPerson } from "../src/types.ts";

describe("one preset string", () => {
  it("keeps the button text when an older preset also stored a different phrase", () => {
    const heads = presetField({ id: "heads", label: "Heads down", message: "Heads down — message me", interruptibility: "dnd" });
    const out = presetField({ id: "out", label: "Out", message: "Out of the house", interruptibility: "busy" });
    const bite = presetField({ id: "bite", label: "Delectable", message: "On a Call", interruptibility: "busy" });
    const office = presetField({ id: "office", label: "In the office", message: "In the basement office", interruptibility: "busy" });
    assert.deepEqual(heads, { id: "heads", text: "Heads down", interruptibility: "dnd" });
    assert.equal(out?.text, "Out");
    assert.equal(bite?.text, "Delectable");
    assert.equal(office?.text, "In the office");
    assert.equal(presetField({ id: "one", text: "Delectable", interruptibility: "busy" })?.text, "Delectable");
  });

  it("rewrites a saved household so each preset stores that one string", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-preset-text-"));
    const file = path.join(dir, "household.json");
    await createStore(file).getPublic();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<{ id: string; presets: unknown[] }> };
    const pat = raw.people.find((person) => person.id === "patrick");
    if (!pat) throw new Error("missing");
    pat.presets = [
      { id: "patrick-heads", label: "Heads down", message: "Heads down — message me", interruptibility: "dnd" },
      { id: "custom-bite", label: "Delectable", message: "On a Call", interruptibility: "busy" },
      { id: "patrick-out", label: "Out", message: "Out of the house", interruptibility: "busy" },
    ];
    fs.writeFileSync(file, JSON.stringify(raw));
    const household = await createStore(file).getPublic();
    const presets = household.people.find((person) => person.id === "patrick")?.presets ?? [];
    assert.deepEqual(
      presets.map((preset) => preset.text),
      ["Heads down", "Delectable", "Out"],
    );
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { people: Array<{ id: string; presets: Array<Record<string, unknown>> }> };
    const saved = stored.people.find((person) => person.id === "patrick")?.presets ?? [];
    assert.equal(saved.every((preset) => typeof preset.text === "string" && !("label" in preset) && !("message" in preset)), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("status time and default", () => {
  it("turns a due Next into the current status and leaves a future Next alone", () => {
    const due = {
      message: "On a call",
      interruptibility: "busy",
      defaultMessage: "Open",
      defaultInterruptibility: "available",
      defaultDurationMinutes: null,
      statusSetAt: "2026-12-08T18:00:00.000Z",
      statusExpiresAt: null,
      nextMessage: "Asleep",
      nextInterruptibility: "dnd",
      nextAt: "2026-12-08T22:00:00.000Z",
    } as StoredPerson;
    assert.equal(applyDueNext([due], new Date("2026-12-08T22:05:00.000Z")), true);
    assert.equal(due.message, "Asleep");
    assert.equal(due.interruptibility, "dnd");
    assert.equal(due.nextMessage, null);
    const waiting = { ...due, message: "Home", nextMessage: "Out", nextInterruptibility: "busy", nextAt: "2026-12-09T02:00:00.000Z" } as StoredPerson;
    assert.equal(applyDueNext([waiting], new Date("2026-12-08T22:05:00.000Z")), false);
    assert.equal(waiting.message, "Home");
    assert.equal(waiting.nextMessage, "Out");
  });

  it("carries a typed end from Next onto the status it becomes", () => {
    const due = {
      message: "On a call",
      interruptibility: "busy",
      defaultMessage: "Open",
      defaultInterruptibility: "available",
      defaultDurationMinutes: 60,
      statusSetAt: "2026-12-08T18:00:00.000Z",
      statusExpiresAt: null,
      statusEndChosen: false,
      nextMessage: "Delectable",
      nextInterruptibility: "busy",
      nextAt: "2026-12-08T22:00:00.000Z",
      nextEndsAt: "2026-12-08T22:30:00.000Z",
    } as StoredPerson;
    assert.equal(applyDueNext([due], new Date("2026-12-08T22:05:00.000Z")), true);
    assert.equal(due.statusExpiresAt, "2026-12-08T22:30:00.000Z");
    assert.equal(due.statusEndChosen, true);
    assert.equal(due.nextEndsAt, null);
  });

  it("moves Next's note onto the status it becomes, and drops a note when the status reverts", () => {
    const due = {
      message: "On a call",
      interruptibility: "busy",
      defaultMessage: "Open",
      defaultInterruptibility: "available",
      defaultDurationMinutes: 60,
      statusSetAt: "2026-12-08T18:00:00.000Z",
      statusExpiresAt: null,
      statusEndChosen: false,
      statusNote: "Old note",
      nextMessage: "Driving",
      nextInterruptibility: "busy",
      nextAt: "2026-12-08T22:00:00.000Z",
      nextEndsAt: null,
      nextNote: "Text me",
    } as StoredPerson;
    assert.equal(applyDueNext([due], new Date("2026-12-08T22:05:00.000Z")), true);
    assert.equal(due.statusNote, "Text me");
    assert.equal(due.nextNote, "");
    assert.equal(revertExpiredStatuses([due], new Date("2026-12-08T23:05:00.000Z")), true);
    assert.equal(due.message, "Open");
    assert.equal(due.statusNote, "");
  });

  it("stamps every starter status, and fills a missing stamp the next time the board is read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-stamp-"));
    const file = path.join(dir, "household.json");
    const seeded = await createStore(file).getPublic();
    const stamps = seeded.people.map((person) => person.statusSetAt);
    assert.equal(stamps.length, 4);
    assert.ok(stamps.every((stamp) => typeof stamp === "string" && !Number.isNaN(Date.parse(stamp ?? ""))));
    assert.equal(new Set(stamps).size, 1);

    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
      people: Array<{ statusSetAt: string | null; updatedAt: string | null }>;
    };
    raw.people[1].statusSetAt = null;
    raw.people[1].updatedAt = "2026-06-01T15:00:00.000Z";
    raw.people[2].statusSetAt = null;
    raw.people[2].updatedAt = null;
    fs.writeFileSync(file, JSON.stringify(raw));
    const reopened = createStore(file);
    const filled = await reopened.getPublic();
    assert.equal(filled.people[1]?.statusSetAt, "2026-06-01T15:00:00.000Z");
    assert.ok(filled.people[2]?.statusSetAt);
    const again = await reopened.getPublic();
    assert.equal(again.people[2]?.statusSetAt, filled.people[2]?.statusSetAt);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reverts an expired status to that person's default", () => {
    const person = {
      message: "In a meeting",
      interruptibility: "busy",
      defaultMessage: "Open",
      defaultInterruptibility: "available",
      defaultDurationMinutes: 60,
      statusSetAt: "2026-12-08T18:00:00.000Z",
      statusExpiresAt: "2026-12-08T19:00:00.000Z",
    } as StoredPerson;
    const changed = revertExpiredStatuses([person], new Date("2026-12-08T19:05:00.000Z"));
    assert.equal(changed, true);
    assert.equal(person.message, "Open");
    assert.equal(person.interruptibility, "available");
    assert.equal(person.statusExpiresAt, null);
    assert.equal(person.statusSetAt, "2026-12-08T19:00:00.000Z");
  });

  it("stamps a status change and leaves the stamp alone when the name changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-status-"));
    const file = path.join(dir, "household.json");
    const store = createStore(file);
    const first = await store.update((data) => {
      const pat = data.people.find((person) => person.id === "patrick");
      if (!pat) throw new Error("missing");
      pat.defaultDurationMinutes = 60;
      pat.message = "Heads down";
      pat.interruptibility = "dnd";
      pat.statusSetAt = "2026-12-08T15:00:00.000Z";
      pat.statusExpiresAt = "2099-01-01T00:00:00.000Z";
      pat.events.push({
        id: "gcal1",
        title: "Budget",
        allDay: false,
        interruptibility: null,
        source: "google",
        date: null,
        endDate: null,
        startTime: null,
        endTime: null,
        start: "2099-01-01T15:00:00.000Z",
        end: "2099-01-01T16:00:00.000Z",
      });
    });
    const stamped = first.people.find((person) => person.id === "patrick");
    assert.equal(stamped?.statusSetAt, "2026-12-08T15:00:00.000Z");

    const publicDir = path.join(dir, "public");
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>Household</title>");
    const app = createHouseholdServer({ dataFile: file, publicDir });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const renamed = await fetch(`${base}/api/people/patrick`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Patrick" }),
      });
      const renamedBody = (await renamed.json()) as { people: Array<{ id: string; name: string; statusSetAt: string | null }> };
      assert.equal(renamedBody.people.find((person) => person.id === "patrick")?.statusSetAt, "2026-12-08T15:00:00.000Z");
      assert.equal(renamedBody.people.find((person) => person.id === "patrick")?.name, "Patrick");

      const status = await fetch(`${base}/api/people/patrick`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "In a meeting", interruptibility: "busy" }),
      });
      const statusBody = (await status.json()) as {
        people: Array<{ id: string; message: string; statusSetAt: string | null; statusExpiresAt: string | null }>;
      };
      const pat = statusBody.people.find((person) => person.id === "patrick");
      assert.equal(pat?.message, "In a meeting");
      assert.notEqual(pat?.statusSetAt, "2026-12-08T15:00:00.000Z");
      assert.ok(pat?.statusExpiresAt);

      const chosen = "2026-12-08T11:00:00.000Z";
      const timed = await fetch(`${base}/api/people/patrick`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ statusSetAt: "2026-12-08T11:07:00.000Z" }),
      });
      const timedBody = (await timed.json()) as { people: Array<{ id: string; message: string; statusSetAt: string | null }> };
      const retimed = timedBody.people.find((person) => person.id === "patrick");
      assert.equal(retimed?.message, "In a meeting");
      assert.equal(retimed?.statusSetAt, chosen);
      assert.equal(snapQuarter(new Date("2026-12-08T11:07:00.000Z")).toISOString(), chosen);
      assert.equal(snapQuarter(new Date("2026-12-08T11:53:00.000Z")).toISOString(), "2026-12-08T12:00:00.000Z");

      type Ends = { people: Array<{ id: string; statusExpiresAt: string | null; statusEndChosen: boolean; nextEndsAt: string | null }> };
      const patch = (body: unknown) =>
        fetch(`${base}/api/people/patrick`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const ended = await patch({ message: "In a meeting", interruptibility: "busy", statusSetAt: chosen, statusEndsAt: "2026-12-08T13:08:00.000Z" });
      const endedPat = ((await ended.json()) as Ends).people.find((person) => person.id === "patrick");
      assert.equal(endedPat?.statusExpiresAt, "2026-12-08T13:15:00.000Z");
      assert.equal(endedPat?.statusEndChosen, true);
      assert.equal((await patch({ statusEndsAt: "2026-12-08T10:00:00.000Z" })).status, 400);
      const reset = await patch({ message: "Heads down", interruptibility: "dnd" });
      assert.equal(((await reset.json()) as Ends).people.find((person) => person.id === "patrick")?.statusEndChosen, false);
      const planned = await patch({
        nextMessage: "Delectable",
        nextInterruptibility: "busy",
        nextAt: "2099-01-01T17:00:00.000Z",
        nextEndsAt: "2099-01-01T17:30:00.000Z",
      });
      assert.equal(((await planned.json()) as Ends).people.find((person) => person.id === "patrick")?.nextEndsAt, "2099-01-01T17:30:00.000Z");
      assert.equal(
        (await patch({ nextMessage: "Delectable", nextInterruptibility: "busy", nextAt: "2099-01-01T17:00:00.000Z", nextEndsAt: "2099-01-01T16:00:00.000Z" })).status,
        400,
      );

      type Notes = { people: Array<{ id: string; message: string; statusNote: string; nextNote: string; statusSetAt: string | null }> };
      const notesOf = async (res: Response) => ((await res.json()) as Notes).people.find((person) => person.id === "patrick");
      const noted = await notesOf(await patch({ message: "Driving", interruptibility: "busy", statusNote: "  Text me,\n I'll call back  " }));
      assert.equal(noted?.statusNote, "Text me, I'll call back");
      // A note alone changes nothing else.
      const renoted = await notesOf(await patch({ statusNote: "Back by 3" }));
      assert.equal(renoted?.statusNote, "Back by 3");
      assert.equal(renoted?.statusSetAt, noted?.statusSetAt);
      // A new status without a note has none.
      assert.equal((await notesOf(await patch({ message: "Home", interruptibility: "available" })))?.statusNote, "");
      const nextNoted = await notesOf(
        await patch({ nextMessage: "Dentist", nextInterruptibility: "busy", nextAt: "2099-01-01T17:00:00.000Z", nextNote: "Bring the card" }),
      );
      assert.equal(nextNoted?.nextNote, "Bring the card");
      assert.equal((await notesOf(await patch({ nextMessage: "Dentist", nextInterruptibility: "busy", nextAt: "2099-01-01T17:00:00.000Z" })))?.nextNote, "");
      assert.equal((await notesOf(await patch({ nextMessage: null })))?.nextNote, "");
      assert.equal((await patch({ statusNote: 5 })).status, 400);

      type Events = { people: Array<{ id: string; events: Array<{ id: string; interruptibility: string | null }> }> };
      const picked = ((await (await patch({ calendarAvailability: { id: "gcal1", interruptibility: "available" } })).json()) as Events).people.find(
        (person) => person.id === "patrick",
      );
      assert.equal(picked?.events.find((event) => event.id === "gcal1")?.interruptibility, "available");
      assert.equal((await patch({ calendarAvailability: { id: "gcal1", interruptibility: "sleepy" } })).status, 400);
      assert.equal((await patch({ calendarAvailability: { id: "nope", interruptibility: "busy" } })).status, 404);
    } finally {
      await new Promise<void>((resolve, reject) => app.server.close((error) => (error ? reject(error) : resolve())));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns the default the next time the household is read after the duration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-expire-"));
    const store = createStore(path.join(dir, "household.json"));
    await store.update((data) => {
      const sue = data.people.find((person) => person.id === "sue");
      if (!sue) throw new Error("missing");
      sue.defaultMessage = "Open";
      sue.defaultInterruptibility = "available";
      sue.defaultDurationMinutes = 60;
      sue.message = "In the basement office";
      sue.interruptibility = "busy";
      sue.statusSetAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      sue.statusExpiresAt = new Date(Date.now() - 60 * 1000).toISOString();
    });
    const household = await store.getPublic();
    const sue = household.people.find((person) => person.id === "sue");
    assert.equal(sue?.message, "Open");
    assert.equal(sue?.interruptibility, "available");
    assert.equal(sue?.statusExpiresAt, null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
