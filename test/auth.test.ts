import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { sign, verify } from "../src/auth.ts";
import { GOOGLE_SCOPES, mapCalendarItems, oauthConfigured, sizedPhotoUrl } from "../src/google.ts";
import { createHouseholdServer } from "../src/server.ts";

describe("google sign-in configuration", () => {
  it("stays off until both OAuth client values are set, and lists the required scopes", () => {
    assert.equal(oauthConfigured({}), false);
    assert.equal(oauthConfigured({ GOOGLE_OAUTH_CLIENT_ID: "id" }), false);
    assert.equal(oauthConfigured({ GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret" }), true);
    assert.ok(GOOGLE_SCOPES.includes("https://www.googleapis.com/auth/calendar.readonly"));
    assert.ok(GOOGLE_SCOPES.includes("https://www.googleapis.com/auth/photospicker.mediaitems.readonly"));
    assert.equal(GOOGLE_SCOPES.includes("openid"), true);
    assert.equal(sizedPhotoUrl("https://lh3.googleusercontent.com/p/abc", 640), "https://lh3.googleusercontent.com/p/abc=w640");
    assert.equal(sizedPhotoUrl("https://lh3.googleusercontent.com/p/abc=w2048-h1024", 320), "https://lh3.googleusercontent.com/p/abc=w320");
  });

  it("maps calendar items and signs a session cookie", () => {
    process.env.SESSION_SECRET = "test-secret";
    const token = sign({ personId: "sue", mode: "dev", exp: Date.now() + 1000 });
    assert.equal(verify(token)?.personId, "sue");
    assert.equal(verify(`${token}x`), null);
    const events = mapCalendarItems([
      { id: "1", summary: "Standup", status: "confirmed", start: { dateTime: "2026-12-08T15:00:00Z" }, end: { dateTime: "2026-12-08T15:30:00Z" } },
      { id: "2", summary: "Away", start: { date: "2026-12-08" }, end: { date: "2026-12-09" } },
      { id: "3", summary: "Cancelled", status: "cancelled", start: { dateTime: "2026-12-08T16:00:00Z" }, end: { dateTime: "2026-12-08T17:00:00Z" } },
    ]);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.source, "google");
    assert.equal(events[1]?.allDay, true);
    assert.equal(events[1]?.date, "2026-12-08");
  });
});

describe("local sign-in shortcut", () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  });

  it("lets this browser pick a person when Google OAuth is not configured", async () => {
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    process.env.SESSION_SECRET = "test-secret";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-auth-"));
    dirs.push(dir);
    const publicDir = path.join(dir, "public");
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>Household</title>");
    const app = createHouseholdServer({ dataFile: path.join(dir, "household.json"), publicDir });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const denied = await fetch(`${base}/api/auth/google/start?personId=sue`);
      assert.equal(denied.status, 400);
      const login = await fetch(`${base}/api/auth/dev`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: "sue" }),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get("set-cookie") ?? "";
      const session = (await fetch(`${base}/api/session`, { headers: { cookie: setCookie.split(";")[0] ?? "" } }).then((res) => res.json())) as {
        personId: string;
        mode: string;
        oauthConfigured: boolean;
      };
      assert.equal(session.oauthConfigured, false);
      assert.equal(session.personId, "sue");
      assert.equal(session.mode, "dev");
    } finally {
      await new Promise<void>((resolve, reject) => app.server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});