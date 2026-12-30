import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createAnswers } from "./answers.ts";
import { openDb } from "./db.ts";
import { createRecords, type Link, type Piece } from "./records.ts";
import { endMark, startMark, triedMark } from "./split.ts";

const dir = await mkdtemp(path.join(tmpdir(), "codeledger-"));
after(() => rm(dir, { recursive: true }));
let files = 0;

const F = "src/combat.ts";
const pieces = (calc: string, max = "80"): Piece[] => [
  { name: "calculate_damage", file: F, code: calc },
  { name: "armor_percent", file: F, code: "a / 100" },
  { name: "resolve_hit", file: F, code: "calculate_damage()" },
  { name: "main", file: "src/main.ts", code: "resolve_hit()", entryPoint: true },
  { name: "old_helper", file: "src/main.ts", code: "nobody calls me" },
  { name: "(rest of file)", file: F, kind: "rest of file", code: `const MAX = ${max}` },
];
const link = (a: string, b: string): Link => ({
  caller: { name: a, file: a === "main" ? "src/main.ts" : F },
  called: { name: b, file: F },
});
const links = [link("main", "resolve_hit"), link("resolve_hit", "calculate_damage"), link("calculate_damage", "armor_percent")];
const items = [
  { key: "S1", description: "Armor reduces damage", howChecked: "test", passCondition: "100 attack, 50 armor gives 50" },
  { key: "S2", description: "Looks right", howChecked: "by hand", passCondition: "Sam agrees" },
];

/** A project taken from scope to approved document: one failure, one fix. */
async function sample() {
  const file = path.join(dir, `${++files}.duckdb`);
  const db = await openDb(file);
  const rec = createRecords(db);
  const ask = createAnswers(db);
  const projectId = await rec.openProject({ name: "game", folder: "/game", language: "TypeScript" });
  const runId = await rec.startRun({ projectId, agent: "claude", task: "Damage" });
  const scopeId = await rec.draftScope({ projectId, runId, goal: "Damage works", outOfScope: "Healing", items });
  const version = async (name: string) =>
    (await db.tx((q) => q("SELECT v.id FROM function_versions v JOIN functions f ON f.id = v.function_id WHERE f.name = $1 AND v.replaced_at IS NULL", [name])))[0]!.id as number;
  const itemIds = (await db.tx((q) => q("SELECT id FROM scope_items ORDER BY id"))).map((r) => r.id as number);
  const build = () => rec.recordBuild({ runId, scopeId, location: "/game", whatChanged: "Damage", why: "Asked for", knownGaps: "None" });
  const scan = (calc: string, max?: string, outside = false) =>
    rec.recordScan({ projectId, runId: outside ? undefined : runId, pieces: pieces(calc, max), links, foundBy: "test scan", reasons: { calculate_damage: "Use a percentage" } });
  return { file, db, rec, ask, projectId, runId, scopeId, itemIds, version, build, scan };
}

async function finished() {
  const s = await sample();
  await s.rec.decideScope(s.scopeId, { approved: true, by: "Sam" });
  const testId = await s.rec.saveTest({ projectId: s.projectId, runId: s.runId, name: "armor test", code: "expect(50)" });
  const testDataId = await s.rec.saveTestData({ projectId: s.projectId, name: "hits", location: "hits.csv", bytes: Buffer.from("100,50") });
  const ran = async () => [await s.version("calculate_damage"), await s.version("armor_percent")];
  await s.scan("attack - armor");
  const build1 = await s.build();
  await s.rec.recordTestRun({ outputId: build1, itemId: s.itemIds[0]!, testId, testDataId, result: "failed", error: "got 0", ranVersions: await ran() });
  await s.scan("attack * (1 - armor_percent())");
  const build2 = await s.build();
  await s.rec.recordTestRun({ outputId: build2, itemId: s.itemIds[0]!, testId, testDataId, result: "passed", ranVersions: await ran() });
  const byHand = () => s.rec.recordTestRun({ outputId: build2, itemId: s.itemIds[1]!, result: "passed", decidedBy: "Sam" });
  const write = async (change = (text: string) => text) => {
    const p = await s.rec.prepareDocument(build2);
    const entry = (f: { mark: string; name: string }) =>
      `${startMark(p.splitKey, f.mark, "feature", ["combat"])}\n### ${f.name}\n**What:** ${f.name} works\n**Why:** percent\n**Watch out:** rounding\n${endMark(p.splitKey, f.mark)}`;
    const calc = p.functions.find((f) => f.name === "calculate_damage")!.mark;
    const markdown = `# Damage\n## What it does\nx\n## How it works\nx\n## Functions\n${p.functions.map(entry).join("\n")}\n## Tried and rejected\n${triedMark(p.splitKey, [calc])}\n**Tried:** flat armor\n**Why rejected:** gave zero damage\n${endMark(p.splitKey, calc)}\n## Known limits\nNone`;
    return s.rec.submitDocument({ outputId: build2, splitKey: p.splitKey, markdown: change(markdown) });
  };
  return { ...s, testId, testDataId, ran, build1, build2, byHand, write };
}
async function documented() {
  const s = await finished();
  await s.byHand();
  const documentId = await s.write();
  await s.rec.decideDocument(documentId, { approved: true, by: "Sam" });
  return s;
}
const statuses = async (s: Awaited<ReturnType<typeof sample>>) =>
  Object.fromEntries((await s.ask.scopeStatus(s.projectId)).map((i) => [i.key, i.status]));

test("question 1: scope status and its proof", async () => {
  const s = await finished();
  assert.deepEqual(await statuses(s), { S1: "proven", S2: "untested" });
  await s.byHand();
  const all = await s.ask.scopeStatus(s.projectId);
  assert.equal(all[0]!.proof[0]!.checkedBy, "armor test v1");
  assert.equal(all[1]!.proof[0]!.checkedBy, "Sam");
  await s.db.close();
});

test("question 2: how a function works and why", async () => {
  const s = await documented();
  const f = await s.ask.explain(s.projectId, "calculate_damage");
  assert.equal(f.docStatus, "current");
  assert.match(f.explanation!, /\*\*Why:\*\* percent/);
  assert.deepEqual([f.version, f.calls, f.calledBy.map((c) => c.name), f.tags], [2, ["armor_percent"], ["resolve_hit"], ["combat"]]);
  assert.deepEqual((await s.ask.near(s.projectId, [f.id])).map((r) => `${r.name}: ${r.says}`), ["armor_percent: armor_percent works", "resolve_hit: resolve_hit works"]);
  assert.deepEqual(f.triedBefore, ["**Tried:** flat armor\n**Why rejected:** gave zero damage"]);
  assert.equal(f.versions[0]!.change_reason, "Use a percentage");
  await s.db.close();
});

test("question 3: what a change affects, through more than one level and through loops", async () => {
  const s = await documented();
  const hit = await s.ask.impact(s.projectId, "armor_percent");
  assert.deepEqual(hit.functions.map((f) => [f.name, f.steps]), [["calculate_damage", 1], ["resolve_hit", 2], ["main", 3]]);
  assert.deepEqual(hit.scopeItems.map((i) => i.key), ["S1", "S2"]);
  await s.rec.recordScan({ projectId: s.projectId, pieces: pieces("attack * (1 - armor_percent())"), links: [...links, link("armor_percent", "resolve_hit")], foundBy: "t" });
  assert.equal((await s.ask.impact(s.projectId, "armor_percent")).functions.length, 3);
  assert.deepEqual((await s.ask.possiblyUnused(s.projectId)).map((f) => f.name), ["old_helper"]);
  await s.db.close();
});

test("question 4: what was tried and why it failed", async () => {
  const s = await finished();
  const again = { outputId: s.build2, itemId: s.itemIds[0]!, testDataId: s.testDataId, ranVersions: await s.ran() };
  // Same everything, other result, and a shorter path through the code: unreliable, not a code change.
  await s.rec.recordTestRun({ ...again, testId: s.testId, result: "failed", error: "got 49", ranVersions: [again.ranVersions[0]!] });
  const v2 = await s.rec.saveTest({ projectId: s.projectId, name: "armor test", code: "expect(51)" });
  await s.rec.recordTestRun({ ...again, testId: v2, result: "passed" });
  await s.rec.recordTestRun({ ...again, testId: v2, result: "could not check", error: "no screen" });
  await s.rec.recordTestRun({ ...again, testId: v2, result: "passed" });
  const runs = await s.ask.itemHistory(s.projectId, "S1");
  assert.deepEqual(runs.map((r) => r.meaning), [
    "First run",
    "The code change caused it",
    "Unreliable: nothing changed, but the result did",
    "Unclear: the test or its data changed too",
    "Nothing to compare",
    "Nothing to compare",
  ]);
  assert.deepEqual([runs[0]!.error, runs[1]!.changedCode], ["got 0", ["calculate_damage"]]);
  assert.ok(runs[0]!.code.includes("calculate_damage v1") && runs[0]!.data === "hits v1");
  await s.db.close();
});

test("later changes make old proof and documentation out of date", async () => {
  const s = await documented();
  const doc = async (name: string) => (await s.ask.explain(s.projectId, name)).docStatus;
  await s.scan("attack * 0.5", "80", true); // edited outside CodeLedger
  assert.deepEqual(await statuses(s), { S1: "needs a new test run", S2: "needs a new test run" });
  assert.equal(await doc("calculate_damage"), "out of date");
  assert.equal(await doc("resolve_hit"), "check: something it calls changed");
  assert.equal(await doc("armor_percent"), "current");
  await s.rec.recordScan({ projectId: s.projectId, pieces: pieces("x").slice(1), links: [link("main", "resolve_hit")], foundBy: "t" });
  assert.equal(await doc("calculate_damage"), "function removed");
  await s.db.close();
});

test("functions are found by filename", async () => {
  const s = await sample();
  const at = (file: string) => ({ name: "handle", file, code: file });
  await s.rec.recordScan({ projectId: s.projectId, runId: s.runId, foundBy: "t", links: [], pieces: [at("src/http/middleware.rs"), at("src/ws/middleware.rs"), at("src/my_middleware.rs")] });
  assert.deepEqual((await s.ask.inFile(s.projectId, "middleware.rs")).map((f) => f.file_path), ["src/http/middleware.rs", "src/ws/middleware.rs"]);
  assert.equal((await s.ask.explain(s.projectId, "handle", "ws/middleware.rs")).file, "src/ws/middleware.rs");
  await assert.rejects(s.ask.explain(s.projectId, "handle", "middleware.rs"), /more than one file.*http.*ws/);
  await s.db.close();
});

test("two projects with the same file and function never mix", async () => {
  const s = await sample();
  const other = await s.rec.openProject({ name: "shop", folder: "/shop", language: "Rust" });
  const scan = (projectId: number, code: string) =>
    s.rec.recordScan({ projectId, foundBy: "t", links: [], pieces: [{ name: "handle", file: "src/middleware.rs", code }] });
  await scan(s.projectId, "game code");
  await scan(other, "shop code v1");
  await scan(other, "shop code v2");
  assert.equal((await s.ask.inFile(other, "middleware.rs")).length, 1);
  assert.deepEqual([(await s.ask.explain(s.projectId, "handle")).code, (await s.ask.explain(other, "handle")).code], ["game code", "shop code v2"]);
  // Exactly one version is current; the old one keeps the date it was replaced.
  const { versions } = await s.ask.explain(other, "handle");
  assert.deepEqual(versions.map((v) => [v.version, v.replaced_at === null, v.created_at instanceof Date]), [[2, true, true], [1, false, true]]);
  await s.db.close();
});

test("changing only a constant makes the proof old", async () => {
  const s = await finished();
  await s.scan("attack * (1 - armor_percent())", "90");
  assert.equal((await statuses(s)).S1, "needs a new test run");
  await s.db.close();
});

test("skipped steps are refused and leave nothing behind", async () => {
  const s = await sample();
  await s.scan("a");
  await assert.rejects(s.build(), /isn't approved/);
  await assert.rejects(s.rec.decideScope(s.scopeId, { approved: false, by: "Sam" }), /needs a reason/);
  await s.rec.decideScope(s.scopeId, { approved: true, by: "Sam" });
  const sub = await s.rec.startRun({ projectId: s.projectId, parentRunId: s.runId, agent: "helper", task: "x" });
  await assert.rejects(s.rec.recordBuild({ runId: sub, scopeId: s.scopeId, location: "/", whatChanged: "x", why: "x", knownGaps: "x" }), /subagent/);
  const outputId = await s.build();
  await assert.rejects(s.rec.recordTestRun({ outputId, itemId: s.itemIds[0]!, result: "passed" }), /needs a test/);
  await s.build();
  await s.build();
  await assert.rejects(s.build(), /3 tries/);
  await s.db.close();

  const f = await finished();
  await assert.rejects(f.write(), /S2 not checked/);
  await f.byHand();
  await assert.rejects(f.write((t) => t.replace("[[LEDGER", " [[LEDGER")), /not a valid mark/);
  const documentId = await f.write();
  const count = () => f.db.tx((q) => q("SELECT (SELECT count(*) FROM doc_entries)::INTEGER AS e, (SELECT count(*) FROM documents)::INTEGER AS d"));
  assert.deepEqual(await count(), [{ e: 0, d: 1 }]); // nothing saved before approval
  await f.rec.decideDocument(documentId, { approved: true, by: "Sam" });
  assert.deepEqual(await count(), [{ e: 5, d: 1 }]);
  await assert.rejects(f.rec.decideDocument(documentId, { approved: true, by: "Sam" }), /already decided/);
  await f.db.close();
});

test("a failed write undoes itself without touching work queued beside it", async () => {
  const s = await sample();
  const bad = s.db.tx(async (q) => {
    await q("UPDATE projects SET name = 'broken'");
    throw new Error("stop");
  });
  const good = s.rec.startRun({ projectId: s.projectId, agent: "claude", task: "beside" });
  await assert.rejects(bad, /stop/);
  await good;
  const [row] = await s.db.tx((q) => q("SELECT name, (SELECT count(*) FROM agent_runs)::INTEGER AS runs FROM projects"));
  assert.deepEqual(row, { name: "game", runs: 2 });
  await s.db.close();
});

test("saved work survives closing, and a sudden kill", async () => {
  const s = await documented();
  await s.db.close();
  const code = `import { openDb } from ${JSON.stringify(path.resolve("server/db.ts"))};
    const db = await openDb(${JSON.stringify(s.file)});
    await db.tx((q) => q("UPDATE projects SET name = 'after kill'"));
    process.stdout.write("saved"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module-typescript", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  const gone = new Promise((r) => child.once("exit", r));
  await new Promise((r) => child.stdout.once("data", r));
  await assert.rejects(openDb(s.file), /lock/i); // one program at a time
  child.kill("SIGKILL");
  await gone;
  const db = await openDb(s.file);
  assert.equal((await db.tx((q) => q("SELECT name FROM projects")))[0]!.name, "after kill");
  assert.equal((await createAnswers(db).explain(s.projectId, "calculate_damage")).docStatus, "current");
  await db.close();
});

test("a function that moves to another file keeps its number and documentation; two that look alike aren't guessed at", async () => {
  const { db, rec, ask, projectId } = await documented();
  const numbers = async () => Object.fromEntries((await db.tx((q) => q("SELECT name || ' in ' || file_path AS at, id FROM functions WHERE removed_at IS NULL"))).map((f) => [f.at, f.id]));
  const before = await numbers();
  const known = await ask.explain(projectId, "calculate_damage");
  const scan = (p: Piece[]) => rec.recordScan({ projectId, pieces: p, links: [], foundBy: "test" });
  const all = pieces(known.code).filter((p) => p.name !== "calculate_damage");
  await scan([...all, { name: "Rules.calculate_damage", file: "src/rules.ts", code: known.code }]);
  assert.equal((await numbers())["Rules.calculate_damage in src/rules.ts"], before[`calculate_damage in ${F}`]);
  const moved = await ask.explain(projectId, "calculate_damage");
  assert.deepEqual([moved.version, moved.explanation, moved.documentId], [known.version, known.explanation, known.documentId]);
  const twice = ["a.ts", "b.ts"].map((file) => ({ name: "old_helper", file, code: "nobody calls me" }));
  await scan([...all.filter((p) => p.name !== "old_helper"), ...twice]);
  const after = await numbers();
  assert.ok(twice.every((t) => after[`old_helper in ${t.file}`] !== before["old_helper in src/main.ts"]));
  await db.close();
});
