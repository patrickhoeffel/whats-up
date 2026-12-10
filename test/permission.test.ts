import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createHouseholdServer } from "../src/server.ts";

describe("who may set a status", () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  });

  it("lets only the person change their own status and day", async () => {
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    process.env.SESSION_SECRET = "test-secret";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-perm-"));
    dirs.push(dir);
    const publicDir = path.join(dir, "public");
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>Household</title>");
    const app = createHouseholdServer({ dataFile: path.join(dir, "household.json"), publicDir });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const cookieFor = async (personId: string) => {
      const login = await fetch(`${base}/api/auth/dev`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId }),
      });
      return (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    };
    try {
      const patrick = await cookieFor("patrick");
      const sue = await cookieFor("sue");
      for (const patch of [
        { message: "Come knock" },
        { interruptibility: "available" },
        { name: "Susan" },
        { showNext: false },
        { nextMessage: "Asleep", nextInterruptibility: "dnd", nextAt: "2026-12-09T03:00:00.000Z" },
        { routines: { weekday: [], weekend: [] } },
      ]) {
        const blocked = await fetch(`${base}/api/people/sue`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: patrick },
          body: JSON.stringify(patch),
        });
        assert.equal(blocked.status, 403, JSON.stringify(patch));
      }
      const own = await fetch(`${base}/api/people/sue`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: sue },
        body: JSON.stringify({ message: "Deep work — door closed", interruptibility: "dnd" }),
      });
      assert.equal(own.status, 200);
      const body = (await own.json()) as { people: Array<Record<string, unknown>> };
      const sueNow = body.people.find((person) => person.id === "sue");
      assert.equal(sueNow?.message, "Deep work — door closed");
      assert.equal("allowOthersToSetStatus" in (sueNow ?? {}), false);
      const hideNext = await fetch(`${base}/api/people/sue`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: sue },
        body: JSON.stringify({ showNext: false }),
      });
      assert.equal(hideNext.status, 200);
      const hidden = (await hideNext.json()) as { people: Array<{ id: string; showNext: boolean }> };
      assert.equal(hidden.people.find((person) => person.id === "sue")?.showNext, false);
      assert.equal(hidden.people.find((person) => person.id === "patrick")?.showNext, true);

      type Shared = { people: Array<{ id: string; message: string; hidden?: boolean; hiddenFrom: string[]; presets: unknown[] }> };
      const hide = await fetch(`${base}/api/people/sue`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: sue },
        body: JSON.stringify({ hiddenFrom: ["patrick"] }),
      });
      assert.equal(hide.status, 200);
      const sueOwn = ((await hide.json()) as Shared).people.find((person) => person.id === "sue");
      assert.deepEqual(sueOwn?.hiddenFrom, ["patrick"]);
      assert.equal(sueOwn?.message, "Deep work — door closed");
      const patView = (await (await fetch(`${base}/api/household`, { headers: { cookie: patrick } })).json()) as Shared;
      const sueForPat = patView.people.find((person) => person.id === "sue");
      assert.equal(sueForPat?.hidden, true);
      assert.equal(sueForPat?.message, "");
      assert.deepEqual(sueForPat?.presets, []);
      assert.deepEqual(sueForPat?.hiddenFrom, []);
      const jon = await cookieFor("person-3");
      const jonView = (await (await fetch(`${base}/api/household`, { headers: { cookie: jon } })).json()) as Shared;
      assert.equal(jonView.people.find((person) => person.id === "sue")?.message, "Deep work — door closed");
      assert.deepEqual(jonView.people.find((person) => person.id === "sue")?.hiddenFrom, []);
      const notTheirs = await fetch(`${base}/api/people/sue`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: patrick },
        body: JSON.stringify({ hiddenFrom: [] }),
      });
      assert.equal(notTheirs.status, 403);
      for (const bad of [["sue"], ["nobody"], "patrick"]) {
        const refused = await fetch(`${base}/api/people/sue`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: sue },
          body: JSON.stringify({ hiddenFrom: bad }),
        });
        assert.equal(refused.status, 400, JSON.stringify(bad));
      }
    } finally {
      await new Promise<void>((resolve, reject) => app.server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});