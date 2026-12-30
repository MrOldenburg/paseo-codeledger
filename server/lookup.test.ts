import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAnswers } from "./answers.ts";
import { openDb } from "./db.ts";
import { callIn, valuesFor, lookUp } from "./lookup.ts";
import { createRecords } from "./records.ts";

test("an agent gets the current version only, and code or history only when it asks", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codeledger-lookup-"));
  const db = await openDb(path.join(dir, "a.duckdb"));
  const records = createRecords(db);
  const projectId = await records.openProject({ name: "p", folder: "/p", language: "C#" });
  const many = Array.from({ length: 60 }, (_, i) => ({ name: `A.User${i}`, file: "A.cs", code: "A.Hit()" }));
  const scan = (code: string) => {
    const hit = { name: "A.Hit", file: "A.cs", code };
    return records.recordScan({ projectId, foundBy: "t", pieces: [hit, ...many], links: many.map((m) => ({ caller: m, called: hit })) });
  };
  await scan("start();\nreturn OLDEST;\nend();");
  const body = (word: string) => `start();\na();\nb();\nc();\nreturn ${word};\nend();`;
  await scan(body("OLD"));
  await scan(body("NEW"));
  const ask = (q: Parameters<typeof lookUp>[2], name = "Hit", version?: number) => lookUp(createAnswers(db), projectId, q, name, undefined, version);
  assert.match(await ask("code"), /^A\.Hit \(fn_\d+\) · A\.cs · v3\nUses: nothing\nUsed by: A\.User0.* and 20 more\n\nstart/);
  assert.match(await ask("code"), /return NEW;\nend\(\);$/);
  assert.doesNotMatch(await ask("code"), /OLD/);
  assert.equal(await ask("changes"), "A.Hit · A.cs · v3 compared with v2\n  ...\n  b();\n  c();\n- return OLD;\n+ return NEW;\n  end();\nOlder versions: v2, v1");
  assert.match(await ask("changes", "Hit", 1), /compared with v1\n[\s\S]*- return OLDEST;/);
  await assert.rejects(ask("changes", "Hit", 3), /no older version 3/);
  assert.match(await ask("changes", "User1"), /its only version so far$/);
  assert.match(await ask("callers"), /^A\.Hit \(fn_\d+\): called by 60 functions\.\nA\.cs\n  A\.User0 Hit\(\)\n[\s\S]*  A\.User9 Hit\(\)$/);
  assert.match(await ask("file", "A.cs"), /^A\.cs\nA\.Hit\n/);
  // With the files at hand it says where: a changed one is told apart from a current one.
  const near = (q: Parameters<typeof lookUp>[2], name: string, text: string) => lookUp(createAnswers(db), projectId, q, name, undefined, undefined, () => text);
  const text = `// top\n${body("NEW")}\n`;
  assert.match(await near("code", "Hit", text), /A\.cs:2-7 · v3/);
  assert.match(await near("code", "Hit", "other"), /changed since the last scan/);
  assert.match(await near("callers", "Hit", "x\nA.Hit()"), /\n  A\.User0 :2 Hit\(\)\n  A\.User1 :2 Hit\(\)\n/);
  assert.match(await near("find", "return new", text), /^A\.Hit \(fn_\d+\) · A\.cs:6 · return NEW;$/);
  assert.match(await ask("code", "Hit, User1"), /^A\.Hit [\s\S]*\n\nA\.User1 /);
  await assert.rejects(ask("code", "Hit, User1, User2, User3, User4"), /At most 4/);
  assert.match(await ask("code", "Wrong.User1"), /^A\.User1 /); // the right name in the wrong class
  assert.match(await ask("impact"), /can reach 60 functions, 60 of them directly\.\nA\.User0 \(fn_\d+\) · A\.cs\n    A\.Hit\(\)\n[\s\S]*and 35 more/);
  assert.match(await ask("path", "User1 to Hit"), /^The shortest chain, 1 calls:\nA\.User1 .*\n    A\.Hit\(\)\nA\.Hit /);
  assert.match(await ask("path", "Hit to User1"), /^Only the other way round/);
  assert.match(await ask("path", "User1 to User2"), /^No chain of calls/);
  assert.deepEqual(callIn("function save() {\n  x = post(`/forms/${id}/review`, y);\n  if (!x) stop();\n}", "answer", "web POST /forms/{id}/review", 1), ["x = post(`/forms/${id}/review`, y);", "if (!x) stop();"]);
  await assert.rejects(ask("code", "Wrong.Nothing"), /No function named/);
  const found = await createAnswers(db).search("HIT", projectId);
  assert.deepEqual(found.functions.map((f) => [f.name, f.file]), [["A.Hit", "A.cs"]]);
  assert.equal((await createAnswers(db).search("user")).functions.length, 30);
  await db.close();
  await rm(dir, { recursive: true });
});

test("the fixed values a function uses come with it, and nothing else", () => {
  const code = "if (far / Pace > LIMIT) return Name;";
  const text = `class A {\n  private const float Pace = 1900f;\n  const int Other = 3;\n  void B() { int Pace = 2; }\n  static string Name() { int Pace = 2; }\n${code}\n}\nconst LIMIT: u32 = 5;\n#define Name 7`;
  assert.deepEqual(valuesFor(code, text), ["private const float Pace = 1900f;", "const LIMIT: u32 = 5;", "#define Name 7"]);
});
