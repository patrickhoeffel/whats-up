import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createStore } from "../src/store.ts";

const dirs: string[] = [];

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-"));
  dirs.push(dir);
  return path.join(dir, "household.json");
}

describe("household file", () => {
  it("seeds four people and keeps edits in the file", () => {
    const file = tempFile();
    const store = createStore(file);
    const first = store.getPublic();
    assert.deepEqual(
      first.people.map((person) => person.name),
      ["Patrick Hoeffel", "Sue", "Person 3", "Person 4"],
    );
    assert.equal(first.people[1]?.events.every((event) => event.source === "example"), true);
    assert.equal(JSON.stringify(first).includes("calendarUrl"), false);

    return store
      .update((data) => {
        const sue = data.people.find((person) => person.id === "sue");
        if (!sue) throw new Error("missing Sue");
        sue.message = "Upstairs";
        sue.calendarUrl = "https://calendar.google.com/calendar/ical/sue/private-SECRET/basic.ics";
      })
      .then((updated) => {
        assert.equal(updated.people.find((person) => person.id === "sue")?.message, "Upstairs");
        assert.equal(updated.people.find((person) => person.id === "sue")?.calendarConnected, true);
        assert.equal(JSON.stringify(updated).includes("SECRET"), false);
        const reopened = createStore(file).getPublic();
        assert.equal(reopened.people.find((person) => person.id === "sue")?.message, "Upstairs");
        assert.equal(reopened.revision, updated.revision);
      });
  });
});
