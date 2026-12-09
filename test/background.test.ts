import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { overrideShowsDot, sameBackground, viewerBackgroundScope } from "../src/background.ts";
import { createStore } from "../src/store.ts";
import type { Background } from "../src/types.ts";

const sea: Background = { color: "#3ea2b1", image: null, gradient: null };
const sky: Background = { color: "#5e9bc9", image: null, gradient: null };

describe("viewer background override", () => {
  it("shows a dot only when someone else's override is different", () => {
    assert.equal(overrideShowsDot(sea, null, false), false);
    assert.equal(overrideShowsDot(sea, sea, false), false);
    assert.equal(overrideShowsDot(sea, { ...sky }, false), true);
    assert.equal(overrideShowsDot(sea, sky, true), false);
    assert.equal(sameBackground({ ...sea, color: "#3EA2B1" }, sea), true);
    assert.equal(
      sameBackground(
        { color: "#3ea2b1", image: null, gradient: { from: "#41a2b0", to: "#aad3d7" } },
        { color: "#3ea2b1", image: null, gradient: { from: "#41A2B0", to: "#AAD3D7" } },
      ),
      true,
    );
  });

  it("keeps a Google account's override off the shared background and off other accounts", () => {
    assert.deepEqual(viewerBackgroundScope({ mode: "google", personId: "patrick", accountKey: "sub-pat" }), {
      kind: "account",
      id: "sub-pat",
    });
    assert.deepEqual(viewerBackgroundScope({ mode: "dev", personId: "patrick", accountKey: null }), {
      kind: "viewer",
      id: "patrick",
    });
    assert.notDeepEqual(
      viewerBackgroundScope({ mode: "dev", personId: "sue", accountKey: null }),
      viewerBackgroundScope({ mode: "dev", personId: "patrick", accountKey: null }),
    );
  });

  it("stores the override without changing the person's chosen background", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-override-"));
    const store = createStore(path.join(dir, "household.json"));
    const before = await store.getPublic();
    const sam = before.people.find((person) => person.id === "person-4");
    const saved = await store.setViewerBackground("sub-pat", "person-4", sky);
    const after = await store.getPublic();
    assert.deepEqual(after.people.find((person) => person.id === "person-4")?.background, sam?.background);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(saved["person-4"], sky);
    assert.equal(await store.getViewerBackgrounds("sub-sue"), null);
    assert.deepEqual(await store.setViewerBackground("sub-pat", "person-4", null), {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
