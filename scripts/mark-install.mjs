// Run by `build` (installs from git) and `postinstall` (your own clone). Leaves a mark by which server/plugin-dir.ts finds this folder again.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
writeFileSync("server/install.json", `${JSON.stringify({ id: randomUUID(), dir: process.cwd() })}\n`);
