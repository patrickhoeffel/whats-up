import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyPersonOrder, normalizeOrder } from "../src/order.ts";
import { createStore } from "../src/store.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("viewer order", () => {
  it("reorders only the list it is given and keeps every person", () => {
    const people = [
      { id: "patrick", name: "Patrick Hoeffel" },
      { id: "sue", name: "Sue" },
      { id: "person-3", name: "Person 3" },
      { id: "person-4", name: "Person 4" },
    ];
    const ordered = applyPersonOrder(people, ["person-4", "sue", "patrick", "person-3"]);
    assert.deepEqual(
      ordered.map((person) => person.id),
      ["person-4", "sue", "patrick", "person-3"],
    );
    assert.deepEqual(normalizeOrder(["sue", "sue", "nope"]), ["sue", "patrick", "person-3", "person-4"]);
    assert.deepEqual(
      people.map((person) => person.id),
      ["patrick", "sue", "person-3", "person-4"],
    );
  });

  it("stores an account order without changing the shared household order", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-order-"));
    const store = createStore(path.join(dir, "household.json"));
    const before = await store.getPublic();
    const saved = await store.setViewerOrder("google-sub-1", ["sue", "patrick", "person-4", "person-3"]);
    const after = await store.getPublic();
    assert.deepEqual(saved, ["sue", "patrick", "person-4", "person-3"]);
    assert.deepEqual(
      after.people.map((person) => person.id),
      before.people.map((person) => person.id),
    );
    assert.equal(after.revision, before.revision);
    assert.deepEqual(await store.getViewerOrder("google-sub-1"), saved);
    assert.equal(await store.getViewerOrder("someone-else"), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});