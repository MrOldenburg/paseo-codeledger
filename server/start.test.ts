import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("an engine that is busy and doesn't answer isn't started a second time", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "start-")), log = path.join(dir, "starts"), quiet = path.join(dir, "quiet");
  const probe = createServer().listen(0), port = (probe.address() as { port: number }).port;
  await new Promise((r) => probe.close(r));
  const fake = path.join(dir, "engine.mjs");
  writeFileSync(fake, `import fs from "node:fs"; import http from "node:http"; fs.appendFileSync(${JSON.stringify(log)}, "x");
http.createServer((q, r) => { if (fs.existsSync(${JSON.stringify(quiet)})) r.destroy(); else r.end("{}"); }).listen(${port}, "127.0.0.1");`);
  const set = { auto: true, name: "", url: `http://127.0.0.1:${port}`, model: "m", command: `${process.execPath} ${fake}`, memoryGb: 0, agent: "" };
  const { createLocal } = await import("./local.ts");
  const local = createLocal(() => set), signal = new AbortController().signal;
  await Promise.all([local.start(signal), local.start(signal)]);
  writeFileSync(quiet, "");
  const again = local.start(signal);
  setTimeout(() => import("node:fs").then((fs) => fs.rmSync(quiet)), 500);
  await again;
  assert.equal(existsSync(log) && readFileSync(log, "utf8"), "x");
  local.stop();
  await assert.rejects(createLocal(() => ({ ...set, model: "" })).start(signal), /No model is set up/);
  await assert.rejects(createLocal(() => ({ ...set, url: "http://127.0.0.1:1", command: "" })).start(signal), /No model answers/);
});
