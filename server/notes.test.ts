import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { createNotes, outdated } from "./notes.ts";
import { createRecords } from "./records.ts";

test("once a project has a note, all that lacks one needs it, and what changed goes first", async () => {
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
  assert.deepEqual(await outdated(db, projectId), [{ file: "never.ts", n: 1, changed: 0 }]);
  await scan(piece("a", "2"), piece("never"), piece("fresh"));
  assert.deepEqual(await outdated(db, projectId), [{ file: "a.ts", n: 1, changed: 1 }, { file: "fresh.ts", n: 1, changed: 0 }, { file: "never.ts", n: 1, changed: 0 }]);
  await db.close();
});

test("notes are written one after the other, skip what fails, and stop when there is nothing left", async () => {
  let left = ["bad", "good", "good2"], busy = 2;
  const wrote: string[] = [];
  let on = true;
  const notes = createNotes({ on: () => on, outdated: async () => left.map((file) => ({ file, n: 1 })), busy: async () => (busy-- > 0 ? "It waits." : null), write: async (_, f) => { wrote.push(f); if (f === "bad") return false; left = left.filter((x) => x !== f); return true; } });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  notes.look(1); await settle();
  assert.deepEqual(wrote, []); // somebody works there
  notes.look(1); await settle();
  notes.look(1); await settle();
  assert.deepEqual(wrote, ["bad", "good", "good2"]); // in one go
  assert.match((await notes.waits(1))!, /no usable note came out/);
  notes.look(1); await settle();
  assert.equal(wrote.length, 3);
  notes.changed(1, ["bad"]); await settle();
  assert.equal(wrote.length, 4);
  left = Array.from({ length: 60 }, (_, i) => `${i}`); notes.look(1); notes.look(1); await settle();
  assert.equal(wrote.length, 64); // however many they are, nobody is asked, and none is written twice
  on = false; left = ["more"]; notes.changed(1, ["more"]); await settle();
  assert.equal(wrote.length, 64); // switched off
  notes.close();
});

test("projects take turns", async () => {
  const left: Record<number, string[]> = { 1: ["a", "b"], 2: ["c", "d"] }, wrote: string[] = [];
  const notes = createNotes({ on: () => true, outdated: async (p) => left[p]!.map((file) => ({ file })), busy: async (p) => { notes.look(p); return null; }, write: async (p, f) => { wrote.push(f); left[p]!.shift(); return true; } });
  notes.look(1); notes.look(2);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(wrote, ["a", "c", "b", "d"]);
  notes.close();
});

test("a project that is being removed is left alone", async () => {
  const wrote: string[] = [];
  const notes = createNotes({ on: () => true, outdated: async () => (wrote.length ? [] : [{ file: "a" }]), busy: async () => null, write: async (_, f) => { wrote.push(f); return true; } });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  notes.look(1); notes.leave(1, true); await settle(); // also when it was about to begin
  notes.look(1); await settle();
  assert.deepEqual(wrote, []);
  notes.leave(1, false); notes.look(1); await settle();
  assert.deepEqual(wrote, ["a"]);
  notes.close();
});
