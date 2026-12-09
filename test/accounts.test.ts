import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { onCloudRun, parseHouseholdAccounts, resolveGoogleAccount } from "../src/accounts.ts";
import { createHouseholdServer } from "../src/server.ts";
import type { HouseholdPersonLink } from "../src/accounts.ts";

const people = (): HouseholdPersonLink[] => [
  { id: "patrick", googleSub: null },
  { id: "sue", googleSub: null },
  { id: "person-3", googleSub: null },
  { id: "person-4", googleSub: null },
];

describe("household google accounts", () => {
  it("lets an allowlisted email claim an unlinked person, and refuses a takeover", () => {
    const allow = parseHouseholdAccounts("patrick:pat.household@example.com, sue:sue.household@example.com, person-3:not-an-email, nope:x@example.com");
    assert.equal(allow.get("pat.household@example.com"), "patrick");
    assert.equal(allow.get("sue.household@example.com"), "sue");
    assert.equal(allow.has("not-an-email"), false);
    assert.equal(allow.has("x@example.com"), false);

    const open = people();
    assert.deepEqual(resolveGoogleAccount(open, { sub: "sub-pat", email: "Pat.Household@example.com" }, allow), {
      ok: true,
      personId: "patrick",
      claim: true,
    });
    assert.deepEqual(resolveGoogleAccount(open, { sub: "sub-stranger", email: "stranger@example.com" }, allow), {
      ok: false,
      reason: "unknown",
    });

    open[0] = { id: "patrick", googleSub: "sub-pat" };
    assert.deepEqual(resolveGoogleAccount(open, { sub: "sub-pat", email: "pat.household@example.com" }, allow), {
      ok: true,
      personId: "patrick",
      claim: false,
    });
    assert.deepEqual(resolveGoogleAccount(open, { sub: "sub-other", email: "pat.household@example.com" }, allow), {
      ok: false,
      reason: "already-linked",
    });
    assert.deepEqual(resolveGoogleAccount(open, { sub: "sub-pat", email: "sue.household@example.com" }, allow), {
      ok: true,
      personId: "patrick",
      claim: false,
    });
  });

  it("hides the household on Cloud Run until Google sign-in is configured and used", async () => {
    assert.equal(onCloudRun({}), false);
    assert.equal(onCloudRun({ K_SERVICE: "whats-up" }), true);
    const previousService = process.env.K_SERVICE;
    const previousId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const previousSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    process.env.K_SERVICE = "whats-up";
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-closed-"));
    const publicDir = path.join(dir, "public");
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>Household</title>");
    const app = createHouseholdServer({ dataFile: path.join(dir, "household.json"), publicDir });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const household = await fetch(`${base}/api/household`);
      assert.equal(household.status, 401);
      const body = await household.text();
      assert.equal(body.includes("Pat"), false);
      assert.equal(body.includes("At my desk"), false);
      const session = (await fetch(`${base}/api/session`).then((res) => res.json())) as {
        cloudRun: boolean;
        oauthConfigured: boolean;
        people: unknown[];
        personId: string | null;
      };
      assert.equal(session.cloudRun, true);
      assert.equal(session.oauthConfigured, false);
      assert.equal((session as { version?: string }).version, "1.0.0");
      assert.equal(session.personId, null);
      assert.deepEqual(session.people, []);
      const shortcut = await fetch(`${base}/api/auth/dev`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: "patrick" }),
      });
      assert.equal(shortcut.status, 403);
    } finally {
      await new Promise<void>((resolve, reject) => app.server.close((error) => (error ? reject(error) : resolve())));
      fs.rmSync(dir, { recursive: true, force: true });
      if (previousService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = previousService;
      if (previousId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      else process.env.GOOGLE_OAUTH_CLIENT_ID = previousId;
      if (previousSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = previousSecret;
    }
  });
});

describe("cleanup accounts env", () => {
  after(() => {
    delete process.env.K_SERVICE;
  });
  it("does not leave Cloud Run set for other files in this process", () => {
    delete process.env.K_SERVICE;
    assert.equal(process.env.K_SERVICE, undefined);
  });
});
