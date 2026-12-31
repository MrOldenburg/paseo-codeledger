import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { listValue } from "./duckdb.ts";

test("an empty list can be asked for and stored", async () => {
  const db = await openDb(":memory:");
  await db.tx(async (q) => {
    assert.equal((await q("SELECT 1 FROM projects WHERE id IN (SELECT unnest($1::INTEGER[]))", [listValue([])])).length, 0);
    await q("CREATE TABLE t (n INTEGER, tags VARCHAR[] NOT NULL)");
    await q("INSERT INTO t VALUES ($1, $2)", [1, listValue([])]);
    await q("INSERT INTO t VALUES ($1, $2)", [2, listValue(["a"])]);
    assert.deepEqual(await q("SELECT len(tags)::INTEGER AS n FROM t ORDER BY t.n"), [{ n: 0 }, { n: 1 }]);
  });
  await db.close();
});

test("a database from before the full pass keeps its jobs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codeledger-db-")), file = path.join(dir, "old.duckdb");
  const old = await openDb(file);
  await old.tx(async (q) => {
    for (const c of ["full_pass", "asked", "allowed"]) await q(`ALTER TABLE jobs DROP COLUMN ${c}`);
    await q("UPDATE harness_info SET schema_version = 5");
    const [p] = await q("INSERT INTO projects (name, folder, language) VALUES ('p', '/p', 'x') RETURNING id");
    const [r] = await q("INSERT INTO agent_runs (project_id, agent, model, task) VALUES ($1, 'a', 'm', 't') RETURNING id", [p!.id]);
    await q("INSERT INTO jobs (project_id, run_id, model, stage) VALUES ($1, $2, 'm', 'done')", [p!.id, r!.id]);
  });
  await old.close();
  for (let i = 0; i < 2; i++) { // and opening it again changes nothing
    const db = await openDb(file);
    assert.deepEqual(await db.tx((q) => q("SELECT stage, full_pass, allowed, (SELECT schema_version FROM harness_info) AS v FROM jobs")), [{ stage: "done", full_pass: false, allowed: null, v: 7 }]);
    await db.close();
  }
  await rm(dir, { recursive: true });
});
