import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INITIAL_RELEASE, assignBuild, formatVersion, parseReleaseBook } from "../src/version.ts";

describe("app version", () => {
  it("shows 1.0.0 before any deploy and bumps only the build number", () => {
    assert.equal(formatVersion(0), "1.0.0");
    assert.equal(formatVersion(1), "1.0.1");
    assert.equal(formatVersion(2), "1.0.2");
  });

  it("gives each revision the next build and does not bump that revision again", () => {
    const first = assignBuild(INITIAL_RELEASE, "whats-up-00005-abc");
    assert.equal(first.build, 1);
    assert.equal(formatVersion(first.build), "1.0.1");
    const again = assignBuild(first.book, "whats-up-00005-abc");
    assert.equal(again.build, 1);
    assert.equal(again.book.nextBuild, 2);
    const second = assignBuild(again.book, "whats-up-00006-def");
    assert.equal(second.build, 2);
    assert.equal(formatVersion(second.build), "1.0.2");
    assert.equal(second.book.nextBuild, 3);
  });

  it("ignores a stored book that is not a release counter", () => {
    assert.deepEqual(parseReleaseBook(null), { nextBuild: 1, byRevision: {} });
    assert.equal(parseReleaseBook({ nextBuild: 4, byRevision: { "rev-a": 3, bad: "nope" } }).byRevision["rev-a"], 3);
    assert.equal(parseReleaseBook({ nextBuild: 4, byRevision: { "rev-a": 3 } }).nextBuild, 4);
  });
});
