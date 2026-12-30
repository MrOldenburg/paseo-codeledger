import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { createNotes, outdated } from "./notes.ts";
import { createRecords } from "./records.ts";

test("only code that changed or came after the first note needs a new one", async () => {
  const db = await openDb(":memory:"), records = createRecords(db);
  const projectId = await records.openProject({ name: "x", folder: "/x", language: "TypeScript" });
  const piece = (n: string, more = "") => ({ name: n, file: `${n}.ts`, code: n + more + "x".repeat(250) });
  const scan = (...pieces: ReturnType<typeof piece>[]) => records.recordScan({ projectId, pieces, links: [], foundBy: "t" });
  await scan(piece("a"), piece("never"));
  assert.deepEqual(await outdated(db, projectId), []); // no notes at all: nothing starts by itself
  await records.createExplaining({ projectId, model: "local", path: "a.ts", folder: "/x" });
  await db.tx((q) => q(`INSERT INTO documents (project_id, output_id, version, full_text, split_key) SELECT $1, max(id), 1, '', 'k' FROM outputs`, [projectId]));
  await db.tx((q) => q(`INSERT INTO doc_entries (project_id, document_id, function_version_id, explanation, entry_type, tags)
    SELECT $1, (SELECT max(id) FROM documents), v.id, 'x', 'helper', ['t'] FROM function_versions v JOIN functions f ON f.id = v.function_id WHERE f.name = 'a'`, [projectId]));
  assert.deepEqual(await outdated(db, projectId), []);
  await scan(piece("a", "2"), piece("never"), piece("fresh"));
  assert.deepEqual(await outdated(db, projectId), [{ file: "a.ts", n: 1 }, { file: "fresh.ts", n: 1 }]);
  await db.close();
});

test("notes wait until it's quiet, skip what fails, and stop when there is nothing left", async () => {
  let left = ["bad", "good", "good2"], busy = 2;
  const wrote: string[] = [];
  let on = true;
  const asked: number[] = [];
  const notes = createNotes({ on: () => on, ask: (_, n) => asked.push(n), outdated: async () => left.map((file) => ({ file, n: 1 })), busy: async () => busy-- > 0, write: async (_, f) => { wrote.push(f); if (f === "bad") return false; left = left.filter((x) => x !== f); return true; } }, 10, 3);
  const settle = () => new Promise((r) => setTimeout(r, 150));
  notes.later(1); notes.later(1);
  await settle();
  assert.deepEqual(wrote, ["bad", "good", "good2"]);
  notes.later(1); await settle();
  assert.equal(wrote.length, 3);
  notes.changed(1, ["bad"]); await settle();
  assert.equal(wrote.length, 4);
  left = ["1", "2", "3", "4"]; notes.later(1); await settle(); notes.later(1); await settle();
  assert.deepEqual([wrote.length, asked, notes.waiting()], [4, [4], [{ project: 1, functions: 4 }]]); // too many: asks, once
  const four = left; left = []; notes.later(1); await settle();
  assert.deepEqual(notes.waiting(), []); // switched back: nothing to ask anymore
  left = four; notes.later(1); await settle();
  assert.deepEqual(asked, [4, 4]);
  notes.allow(1); await settle();
  assert.deepEqual([wrote.length, notes.waiting()], [8, []]);
  on = false; left = ["more"]; notes.changed(1, ["more"]); await settle();
  assert.equal(wrote.length, 8); // switched off
  notes.close();
});
