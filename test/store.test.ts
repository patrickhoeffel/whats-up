import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { backgroundField, createStore, selectStoreKind } from "../src/store.ts";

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
    assert.equal(first.people[1]?.events.every((event) => event.source === "example"), true);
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
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as {
      people: Array<{ background: { color: string; image: string | null; gradient: { from: string; to: string } | null } }>;
    };
    kept.people[0].background = { color: "#1a4a58", image: null, gradient: { from: "#1a4a58", to: "#7eb8c9" } };
    fs.writeFileSync(file, JSON.stringify(kept));
    const preserved = await createStore(file).getPublic();
    assert.equal(preserved.people[0]?.background.color, "#1a4a58");
    assert.equal(preserved.people[0]?.background.gradient, null);
    const plain = backgroundField({ color: "#1A4A58", image: null });
    assert.deepEqual(plain, { color: "#1a4a58", image: null, gradient: null });
    const gradient = backgroundField({ color: "#1a4a58", image: null, gradient: { from: "#1A4A58", to: "#E7B3B8" } });
    assert.deepEqual(gradient, { color: "#1a4a58", image: null, gradient: null });
    assert.deepEqual(backgroundField({ color: "#1a4a58", image: null, gradient: { from: "red", to: "#ffffff" } }), {
      color: "#1a4a58",
      image: null,
      gradient: null,
    });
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
