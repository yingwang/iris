import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { extname, join } from "node:path";
import process from "node:process";

const roots = ["server", "web/public", "scripts"];
const files = [];

async function collect(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.name === "whisper.cpp") continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) await collect(child);
    else if ([".js", ".mjs"].includes(extname(entry.name))) files.push(child);
  }
}

for (const root of roots) await collect(root);

for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status ?? 1);
  }
}

console.log(`syntax checked ${files.length} JavaScript files`);
