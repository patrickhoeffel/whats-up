import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createHouseholdServer } from "../src/server.ts";

const dirs: string[] = [];

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "household-http-"));
  dirs.push(dir);
  const publicDir = path.join(dir, "public");
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>Household</title>");
  fs.writeFileSync(path.join(publicDir, "styles.css"), "body{margin:0}");
  const app = createHouseholdServer({ dataFile: path.join(dir, "household.json"), publicDir });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => app.server.close((error) => (error ? reject(error) : resolve())));
  }
}

describe("household api", () => {
  it("shares a status between two requests and hides the calendar secret", async () => {
    await withServer(async (base) => {
      const first = (await fetch(`${base}/api/household`).then((res) => res.json())) as {
        revision: number;
        people: Array<{ id: string; name: string; calendarConnected: boolean }>;
      };
      assert.equal(first.people[2]?.name, "Person 3");
      const patched = await fetch(`${base}/api/people/person-3`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Alex" }),
      });
      assert.equal(patched.status, 200);
      const second = (await fetch(`${base}/api/household`).then((res) => res.json())) as {
        revision: number;
        people: Array<{ id: string; name: string }>;
      };
      assert.equal(second.people.find((person) => person.id === "person-3")?.name, "Alex");
      assert.ok(second.revision > first.revision);
      const unchanged = await fetch(`${base}/api/household?since=${second.revision}`);
      assert.equal(unchanged.status, 204);

      const rejected = await fetch(`${base}/api/people/sue/calendar`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/secret.ics" }),
      });
      assert.equal(rejected.status, 400);

      const css = await fetch(`${base}/styles.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get("content-type") || "", /text\/css/);
    });
  });

  it("refuses a non-jpeg background", async () => {
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/people/patrick`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ background: { color: "#1a4a58", image: "data:image/svg+xml;base64,PHN2Zy8+" } }),
      });
      assert.equal(response.status, 400);
    });
  });
});
