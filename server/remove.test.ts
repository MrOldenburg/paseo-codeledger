import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { createRecords } from "./records.ts";

test("a removed project leaves nothing behind, and the others stay whole", async () => {
  const db = await openDb(":memory:"), records = createRecords(db);
  const make = async (name: string) => {
    const projectId = await records.openProject({ name, folder: `/${name}`, language: "TypeScript" });
    const piece = (n: string) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) });
    await records.recordScan({ projectId, pieces: [piece("a"), piece("b")], links: [{ caller: piece("a"), called: piece("b") }], foundBy: "t" });
    await records.createExplaining({ projectId, model: "local", path: "a.ts", folder: `/${name}` });
    await db.tx((q) => q("INSERT INTO agent_runs (project_id, agent, task, parent_run_id) SELECT $1, 'x', 'x', max(id) FROM agent_runs WHERE project_id = $1", [projectId]));
    await db.tx((q) => q("INSERT INTO documents (project_id, output_id, version, full_text, split_key) SELECT $1, max(id), 1, '', 'k' FROM outputs WHERE project_id = $1", [projectId]));
    await db.tx((q) => q("INSERT INTO doc_entries (project_id, document_id, function_version_id, explanation, entry_type, tags) SELECT $1, (SELECT max(id) FROM documents), max(id), 'x', 'helper', ['t'] FROM function_versions WHERE project_id = $1", [projectId]));
    return projectId;
  };
  const counts = () => db.tx(async (q) => {
    const out: Record<string, number> = {};
    for (const { t } of await q("SELECT table_name AS t FROM duckdb_tables() WHERE table_name <> 'harness_info' ORDER BY 1")) out[t] = (await q(`SELECT count(*)::INTEGER AS n FROM ${t}`))[0]!.n;
    return out;
  });
  await make("stays");
  const before = await counts();
  const gone = await make("goes");
  assert.notDeepEqual(await counts(), before);
  await records.removeProject(gone);
  assert.deepEqual(await counts(), before);
  await db.close();
});
