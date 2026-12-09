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
      assert.equal(first.people[2]?.name, "Jon");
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

  it("stores a shared photo outside the person record and serves it to signed-in readers", async () => {
    await withServer(async (base) => {
      const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCxRRRXtnwp/9k=";
      const saved = await fetch(`${base}/api/people/sue`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ background: { color: "#d17d83", image: `data:image/jpeg;base64,${jpeg}`, imageName: "IMG_2041.jpg" } }),
      });
      assert.equal(saved.status, 200);
      const household = (await saved.json()) as { people: Array<{ id: string; background: { image: string | null; imageName?: string | null } }> };
      const image = household.people.find((person) => person.id === "sue")?.background.image ?? "";
      assert.match(image, /^\/api\/people\/sue\/background\.jpg\?v=\d+$/);
      assert.equal(image.includes("base64"), false);
      assert.equal(household.people.find((person) => person.id === "sue")?.background.imageName, "IMG_2041.jpg");
      const photo = await fetch(`${base}${image}`);
      assert.equal(photo.status, 200);
      assert.match(photo.headers.get("content-type") || "", /image\/jpeg/);
      const bytes = Buffer.from(await photo.arrayBuffer());
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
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
