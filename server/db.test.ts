import assert from "node:assert/strict";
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
