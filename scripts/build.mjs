import * as esbuild from "esbuild";
import { mkdir, copyFile, writeFile } from "node:fs/promises";

await mkdir("dist/public", { recursive: true });

await esbuild.build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: "dist/server.js",
  target: "node22",
  legalComments: "none",
  external: ["firebase-admin", "firebase-admin/app", "firebase-admin/firestore"],
});

await esbuild.build({
  entryPoints: ["src/client/app.ts"],
  bundle: true,
  format: "esm",
  outfile: "dist/public/app.js",
  target: "es2022",
  legalComments: "none",
});

await copyFile("src/client/index.html", "dist/public/index.html");
await copyFile("src/client/styles.css", "dist/public/styles.css");
await copyFile("src/client/clock.svg", "dist/public/clock.svg");
await copyFile("src/client/manifest.webmanifest", "dist/public/manifest.webmanifest");
await mkdir("dist/public/icons", { recursive: true });
for (const name of ["icon-192.png", "icon-512.png", "icon-maskable-192.png", "icon-maskable-512.png"]) {
  await copyFile(`src/client/icons/${name}`, `dist/public/icons/${name}`);
}
await writeFile("dist/package.json", JSON.stringify({ private: true, type: "module" }) + "\n");

console.log("Built dist/server.js and dist/public. Run: node dist/server.js");
