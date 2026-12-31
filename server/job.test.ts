import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createAnswers } from "./answers.ts";
import { runCommand } from "./command.ts";
import { openDb } from "./db.ts";
import { createJobs, type Jobs, toApprove } from "./job.ts";
import { lookUp } from "./lookup.ts";
import { createRecords, type Piece } from "./records.ts";
import { putAllBack, swapIn, withOldTest } from "./swap.ts";

const CHECK = 'got=$(bash add.sh); test "$got" = 5 || { echo "got $got"; exit 1; }';
const root = await mkdtemp(path.join(tmpdir(), "codeledger-job-"));
after(() => rm(root, { recursive: true }));
let n = 0;

/** A project of one script, and an agent that does what the test tells it to at each message. */
async function world(script: (say: string, forms: Jobs["forms"], id: number, folder: string) => Promise<string | void>) {
  const folder = path.join(root, `p${++n}`);
  await runCommand(`mkdir -p ${folder}`, root, 1);
  await writeFile(path.join(folder, "add.sh"), "echo 0");
  await writeFile(path.join(folder, "check.sh"), CHECK);
  const file = path.join(root, `${n}.duckdb`);
  let db = await openDb(file);
  const told: string[] = [];
  const said: string[] = [];
  const helpers: { id: string; task: string }[] = [];
  const scan = async () => {
    const code = await readFile(path.join(folder, "add.sh"), "utf8");
    if (code.includes("SYNTAX")) throw new Error("The code does not compile:\nadd.sh: SYNTAX");
    return { pieces: [{ name: "add", file: "add.sh", code }], links: [], languages: ["Bash"], notes: [], checkedBy: "" };
  };
  const deps = { cancel: async () => {}, subagents: async () => helpers, swaps: path.join(root, "swaps"), tell: (_: unknown, text: string) => void told.push(text) };
  const make = () => {
    const jobs: Jobs = createJobs({
      ...deps, records: createRecords(db), scan,
      turn: async (job, message) => {
        said.push(message);
        const error = (await script(message, jobs.forms, job.id, folder)) ?? null;
        return { agentId: "agent-1", error, tokensIn: 10, tokensOut: 1 };
      },
    });
    return jobs;
  };
  const w = { deps, script, folder, helpers, told, said, jobs: make(), db, async restart() { await w.jobs.close(); await db.close(); w.db = db = await openDb(file); w.jobs = make(); await w.jobs.recover(); } };
  const start = async () => { const id = await w.jobs.start({ folder, name: "sum", task: "add.sh must print 5", model: "m" }); await w.jobs.settled(id); return id; };
  const stage = async (id: number) => (await w.jobs.list()).find((j) => j.id === id)!;
  return { w, start, stage };
}

const scope = { goal: "add.sh prints 5", outOfScope: "Anything else", items: [{ key: "S1", description: "It prints 5", howChecked: "command", passCondition: "prints exactly 5" }], commands: ["bash check.sh"] };
const plan = { prepare: "", tests: [{ item: "S1", name: "sum", command: "bash check.sh", source: ["check.sh"], minutes: 1 }], byHand: [] };
const report = { whatChanged: "The sum", why: "Asked for", knownGaps: "None" };
const write = (folder: string, text: string) => writeFile(path.join(folder, "add.sh"), text);
const document = (say: string) => {
  const key = /LEDGER-SPLIT (\w+)/.exec(say)![1];
  const fn = /- (fn_\d+) = add/.exec(say)![1];
  return `# Sum\n## What it does\nAdds.\n## How it works\nPrints.\n## Functions\n[[LEDGER-SPLIT ${key} START function=${fn} type=fix tags=sum]]\n**What:** prints 5\n**Why:** asked\n**Watch out:** nothing\n[[LEDGER-SPLIT ${key} END function=${fn}]]\n## Tried and rejected\n[[LEDGER-SPLIT ${key} TRIED function=${fn}]]\n**Tried:** 4\n**Why rejected:** not 5\n[[LEDGER-SPLIT ${key} END function=${fn}]]\n## Known limits\nNone`;
};

test("a job goes from scope to approved document, through a failure and two rejections", async () => {
  let tries = 0;
  const { w, start, stage } = await world(async (say, forms, id, folder) => {
    if (say.includes("Step 1")) await forms.scope(id, scope);
    else if (say.includes("Step 2")) {
      await assert.rejects(forms.build(id, report), /the job is at "testing"/); // steps can't be skipped
      await assert.rejects(forms.tests(id, { ...plan, tests: [] }), /S1 has no test/);
      await forms.tests(id, plan);
    } else if (say.includes("Step 3")) {
      await write(folder, ++tries === 1 ? "echo 4" : "echo 5");
      await forms.build(id, report);
    } else {
      await assert.rejects(forms.document(id, "# Nothing"), /can't be split/);
      await forms.document(id, document(say));
    }
  });
  const id = await start();
  assert.equal((await stage(id)).stage, "scope ready");
  await assert.rejects(w.jobs.decideDocument(id, { approved: true, by: "S" }), /Not possible now/);
  await assert.rejects(start(), /already has an open job/);
  await w.jobs.decideScope(id, { approved: false, by: "S", note: "Name the number" });
  await w.jobs.settled(id);
  assert.match(w.said.at(-1)!, /Sent back: Name the number/);
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  await w.jobs.settled(id);
  assert.equal((await stage(id)).stage, "document ready");
  assert.ok(w.said.some((s) => /Try 1 of 3 failed[\s\S]*got 4/.test(s)), "the agent is told what failed");
  const blocks = (await w.jobs.page(id))!;
  const page = blocks.map((b) => b.text).join("\n");
  const part = blocks.find((b) => b.functionId)!;
  assert.equal(part.name, "add");
  assert.match(part.text, /^add\.sh · v3 · changed in this build · fix · sum\n\n\*\*What:\*\*[\s\S]*nothing$/);
  assert.match(page, /try 2 of 3|try 2/);
  assert.match(page, /\| S1 \| prints exactly 5 \| failed, as it should: got 0 \| passed \|/);
  assert.match(page, /5\. \*\*Functions\*\* add v3/);
  assert.doesNotMatch(page, /LEDGER-SPLIT/);
  await w.jobs.decideDocument(id, { approved: false, by: "S", note: "Shorter" });
  await w.jobs.settled(id);
  assert.match(w.said.at(-1)!, /Sent back: Shorter/);
  await w.jobs.decideDocument(id, { approved: true, by: "S" });
  const done = await stage(id);
  assert.equal(done.stage, "done");
  assert.equal(done.tokens_in, w.said.length * 10);
  const known = await createAnswers(w.db).explain(done.project_id, "add");
  assert.equal(known.docStatus, "current");
  assert.match(known.triedBefore[0]!, /not 5/);
  assert.equal(known.proof[0]!.status, "proven");
  // Plain words, with other endings and one that isn't there: "print" from the explanation, "sums" from the tags.
  const notes = await createAnswers(w.db).notes(done.project_id);
  assert.ok(notes.count > 0 && notes.books[0]!.startsWith("# Sum") && notes.books[0]!.includes("### add in add.sh"), notes.books[0]);
  assert.equal(notes.bookOf.get(part.functionId!), 0);
  const byWords = await createAnswers(w.db).search("what prints the sums quickly");
  assert.deepEqual([byWords.functions[0]!.name, byWords.functions[0]!.why, byWords.documents[0]!.title], ["add", "What: prints 5", "Sum"]);
  assert.deepEqual(await createAnswers(w.db).search("total nonsense here"), { functions: [], documents: [] });
  const ask = (question: "document" | "code", name: string) => lookUp(createAnswers(w.db), done.project_id, question, name);
  const told = await ask("code", `fn_${part.functionId}`);
  assert.match(told, /^add \(fn_\d+\)[\s\S]*What:\*\* prints 5[\s\S]*\*\*Watch out:\*\* nothing\nMore: document \d+\n[\s\S]*\n\necho 5$/);
  const whole = await ask("document", /document \d+/.exec(told)![0]);
  assert.match(whole, /## How it works\nPrints\.\n## Functions\n\n- add \(fn_\d+\)\n\n## Tried and rejected\n\*\*Tried:\*\* 4[\s\S]*## Known limits/);
  assert.doesNotMatch(whole, /LEDGER-SPLIT|prints 5/);
  assert.deepEqual((await createAnswers(w.db).documents()).map((d) => [d.job, d.title]), [[id, "Sum"]]);
  const line = (await readFile(path.join(w.folder, "add.sh"), "utf8")).trim();
  assert.deepEqual((await createAnswers(w.db).holding(done.project_id, "add.sh", [line])).map((f) => f.name), ["add"]);
  assert.deepEqual(await createAnswers(w.db).holding(done.project_id, "add.sh", ["not in there"]), []);
  const card = await createAnswers(w.db).card(part.functionId!);
  assert.deepEqual([card.name, card.version, card.docStatus], ["add", 3, "current"]);
  const [v3, v2, v1] = card.lineage;
  assert.deepEqual([v3!.job, v3!.scope, v3!.document], [id, "Scope v2, approved by S", "Document v2, approved"]);
  assert.match(v3!.build!, /try 2$/);
  assert.deepEqual([v3!.proof[0]!.name, v3!.proof[0]!.result, v3!.title], ["sum", "passed", "Sum"]);
  assert.match(v3!.changes!, /^- echo 4$[^]*^\+ echo 5$/m);
  assert.equal(v1!.changes, null);
  assert.equal(v2!.proof[0]!.result, "failed");
  assert.deepEqual([v1!.job, v1!.build, v1!.proof], [null, null, []]); // was there before any job
  await w.db.close();
});

test("three failed tries stop the job; code that doesn't compile costs none", async () => {
  let builds = 0;
  const { w, start, stage } = await world(async (say, forms, id, folder) => {
    if (say.includes("Step 1")) await forms.scope(id, scope);
    else if (say.includes("Step 2")) await forms.tests(id, plan);
    else { await write(folder, ++builds === 2 ? "SYNTAX" : `echo ${builds + 10}`); await forms.build(id, report); }
  });
  const id = await start();
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  await w.jobs.settled(id);
  assert.equal(builds, 4);
  const job = await stage(id);
  assert.equal(job.stage, "stopped");
  assert.match(job.note, /Still failing after 3 tries: S1/);
  assert.ok(w.said.some((s) => /Sent back: The code can't be checked.*\n.*SYNTAX/.test(s)));
  await w.db.close();
});

test("an agent that stops early is reminded, then the job pauses; a plan limit pauses too; both go on after a restart", async () => {
  let mode = "silent";
  const { w, start, stage } = await world(async (say, forms, id) => {
    if (mode === "silent") return;
    if (mode === "limit") return "You've hit your limit";
    if (say.includes("Step 1")) await forms.scope(id, scope);
  });
  const id = await start();
  assert.equal(w.said.length, 3);
  assert.match((await stage(id)).note, /without handing in ledger_submit_scope/);
  mode = "limit";
  await w.jobs.resume(id);
  await w.jobs.settled(id);
  assert.equal((await stage(id)).note, "You've hit your limit");
  await w.restart();
  mode = "works";
  await w.jobs.resume(id);
  await w.jobs.settled(id);
  assert.equal((await stage(id)).stage, "scope ready");
  await w.jobs.stop(id);
  assert.equal((await stage(id)).stage, "stopped");
  await assert.rejects(w.jobs.resume(id), /Not possible now/);
  await w.db.close();
});

test("a check cut short by a restart goes on with the same try, and a person settles what no test can", async () => {
  const items = [...scope.items, { key: "S2", description: "Looks right", howChecked: "by hand", passCondition: "S agrees" }];
  const flag = path.join(root, "slow");
  const slow = { ...plan, tests: [{ ...plan.tests[0]!, command: `test ! -e ${flag} || sleep 30; ${plan.tests[0]!.command}` }], byHand: [{ item: "S2", why: "Looks" }] };
  const { w, start, stage } = await world(async (say, forms, id, folder) => {
    if (say.includes("Step 1")) await forms.scope(id, { ...scope, items, commands: [slow.tests[0]!.command] });
    else if (say.includes("Step 2")) await forms.tests(id, slow);
    else if (say.includes("Step 3")) { await writeFile(flag, ""); await write(folder, "echo 5"); await forms.build(id, report); }
    else await forms.document(id, document(say));
  });
  const id = await start();
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  while (!(await stage(id)).output_id) await new Promise((r) => setTimeout(r, 20));
  await w.restart();
  assert.deepEqual([(await stage(id)).stage, (await stage(id)).paused_stage], ["paused", "checking"]);
  await rm(flag);
  await w.jobs.resume(id);
  await w.jobs.settled(id);
  assert.equal((await stage(id)).stage, "check by hand");
  await assert.rejects(w.jobs.checkByHand(id, { item: "S1", passed: true, by: "S" }), /isn't waiting/);
  await w.jobs.checkByHand(id, { item: "S2", passed: true, by: "S" });
  await w.jobs.settled(id);
  assert.match((await w.jobs.page(id))!.map((b) => b.text).join("\n"), /try 1 [\s\S]*\| S2 \| S agrees \| not run \| passed \| \d+ \| S \|/);
  await w.db.close();
});

test("no command runs before a person approved exactly that one", async () => {
  const ran = path.join(root, "ran"), mark = (n: number) => `echo ${n} >> ${ran}; bash check.sh`;
  const runs = async () => (existsSync(ran) ? (await readFile(ran, "utf8")).trim().split("\n") : []);
  const withCommand = (command: string, prepare = "") => ({ ...plan, prepare, tests: [{ ...plan.tests[0]!, command }] });
  let step2 = 0, step3 = 0;
  const { w, start, stage } = await world(async (say, forms, id, folder) => {
    if (say.includes("Step 1")) {
      await assert.rejects(forms.scope(id, { ...scope, commands: ["true \u202e# eslaf"] }), /invisible characters/);
      await forms.scope(id, { ...scope, commands: [mark(1)] });
    } else if (say.includes("Step 2")) await forms.tests(id, ++step2 === 1 ? withCommand(mark(1), `echo sneaky >> ${ran}`) : withCommand(mark(1)));
    else if (say.includes("Step 3")) {
      await write(folder, "echo 5");
      if (++step3 < 3) await forms.tests(id, withCommand(mark(step3 + 1)));
      await forms.build(id, report);
    } else await forms.document(id, document(say));
  });
  const id = await start(), now = async () => { await w.jobs.settled(id); const j = await stage(id); return [j.stage, toApprove(j)]; };
  assert.deepEqual(await now(), ["scope ready", [mark(1)]]);
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  // A command to prepare that the scope didn't name: not even the approved test runs.
  assert.deepEqual(await now(), ["commands ready", [`echo sneaky >> ${ran}`]]);
  assert.match(w.told.at(-1)!, /approve the commands/);
  await w.restart(); // and it still waits after a restart
  assert.deepEqual([(await now())[0], await runs()], ["commands ready", []]);
  await assert.rejects(w.jobs.resume(id), /Not possible now/);
  await assert.rejects(w.jobs.forms.tests(id, plan), /Not possible now/);
  await assert.rejects(w.jobs.decideCommands(id, { approved: false }), /Say what is wrong/);
  await w.jobs.decideCommands(id, { approved: false, note: "No preparing" });
  // Sent back, handed in with the approved one, proved once. Then it was changed while building.
  assert.deepEqual([await now(), await runs()], [["commands ready", [mark(2)]], ["1"]]);
  assert.ok(w.said.some((s) => /did not approve these commands:\necho sneaky.*\nTheir reason: No preparing/.test(s)));
  await w.jobs.decideCommands(id, { approved: false, note: "Keep the test" });
  assert.deepEqual([await now(), await runs()], [["commands ready", [mark(3)]], ["1"]]);
  await w.jobs.decideCommands(id, { approved: true });
  assert.deepEqual([(await now())[0], await runs()], ["document ready", ["1", "3", "1"]]); // the new one, and the proven one on the new code
  await w.db.close();
});

test("a test that passes before the build is sent back, unless it says what it guards", async () => {
  let asked = 0;
  const easy = { ...plan.tests[0]!, name: "easy", command: "true" };
  const { w, start, stage } = await world(async (say, forms, id) => {
    if (say.includes("Step 1")) await forms.scope(id, { ...scope, commands: [...scope.commands, "true", "no-such-program"] });
    else if (say.includes("Step 2")) {
      asked++;
      await forms.tests(id, { ...plan, tests: [plan.tests[0]!, asked === 1 ? easy : asked === 2 ? { ...easy, command: "no-such-program" } : { ...easy, guard: "the rest stays" }] });
    } else return "enough";
  });
  const id = await start();
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  await w.jobs.settled(id);
  assert.equal(asked, 3);
  assert.match(w.said[2]!, /"easy" passes already/);
  assert.doesNotMatch(w.said[2]!, /"sum" passes/);
  assert.match(w.said[3]!, /"easy" couldn't run/);
  assert.equal((await stage(id)).paused_stage, "building");
  await w.db.close();
});

test("a test made easier on the way is found out: the old one runs on the new code, and the new one stands again afterwards", async () => {
  const { w, start, stage } = await world(async (say, forms, id, folder) => {
    if (say.includes("Step 1")) await forms.scope(id, scope);
    else if (say.includes("Step 2")) await forms.tests(id, plan);
    else if (say.includes("Step 3")) {
      await write(folder, "echo 4");
      await writeFile(path.join(folder, "check.sh"), "test $(bash add.sh) = 4 # easier");
      await forms.build(id, report);
    } else await forms.document(id, document(say));
  });
  const id = await start();
  await w.jobs.decideScope(id, { approved: true, by: "S" });
  await w.jobs.settled(id);
  assert.equal((await stage(id)).stage, "document ready");
  const page = (await w.jobs.page(id))!.map((b) => b.text).join("\n");
  assert.match(page, /The earlier sum v1 \(S1\) on the finished code: \*\*failed\*\*\. got 4/);
  assert.match(await readFile(path.join(w.folder, "check.sh"), "utf8"), /easier/);
  await w.db.close();
});

test("an old test is put back even after a crash, but never over somebody's edit", async () => {
  const dir = path.join(root, "notes");
  const file = path.join(root, "t.txt");
  const swap = async () => { await writeFile(file, "a NEW b"); return swapIn(dir, "x", root, await withOldTest(root, parts("NEW"), parts("OLD"))); };
  const parts = (code: string) => ({ command: "", minutes: 1, sources: [{ source: "f", file: "t.txt", whole: false, code: [code] }] });
  await swap();
  assert.equal(await readFile(file, "utf8"), "a OLD b");
  await putAllBack(dir); // as at the next start
  assert.equal(await readFile(file, "utf8"), "a NEW b");
  const back = await swap();
  await writeFile(file, "mine");
  await assert.rejects(back(), /was edited while an old test was in it/);
  assert.equal(await readFile(file, "utf8"), "mine");
  await writeFile(file, "NEW NEW");
  await assert.rejects(withOldTest(root, parts("NEW"), parts("OLD")), /exactly once/);
});

test("no step ends before every subagent is reported", async () => {
  const { w, start, stage } = await world(async (_, forms, id) => {
    if (w.said.length === 1) return; // so that the job knows its agent
    w.helpers.push({ id: "a1", task: "look around" });
    await assert.rejects(forms.scope(id, scope), /First hand in ledger_report_subagent for: \d+ \(look around\)/);
    const [run] = await createRecords(w.db).subagents((await stage(id)).run_id);
    const r = { type: "research" as const, summary: "found add.sh", sources: "add.sh", problems: "None", used: true, usedReason: "it was right" };
    await assert.rejects(forms.subagent(id, { ...r, run: 1 }), /has no subagent 1/);
    await forms.subagent(id, { ...r, run: run!.id });
    await forms.scope(id, scope);
  });
  const id = await start();
  assert.equal((await stage(id)).stage, "scope ready");
  await w.db.close();
});

test("a command is judged by its exit code, a hang fails, and nothing it started stays behind", async () => {
  const mark = path.join(root, "late");
  assert.equal((await runCommand("exit 0", root, 1)).result, "passed");
  assert.equal((await runCommand("echo no; exit 3", root, 1)).output, "no\nExit code 3");
  assert.equal((await runCommand("no-such-program", root, 1)).result, "could not check");
  const hung = await runCommand(`(sleep 1; touch ${mark}) & sleep 60`, root, 0.005);
  assert.equal(hung.result, "failed");
  assert.match(hung.output, /didn't finish/);
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!existsSync(mark));
});

test("existing code is documented file by file, most used first, without a scope, a test or a change", async () => {
  const { w, stage } = await world(async (say, forms, id) => {
    const key = /LEDGER-SPLIT (\w+)/.exec(say)![1];
    const needed = [...say.matchAll(/^- (fn_\d+) = (\w+) in/gm)].map((m) => m[1]);
    const entry = (fn: string | undefined) => `[[LEDGER-SPLIT ${key} START function=${fn} type=helper tags=rules]]\n**What:** counts\n**Why:** Not stated in the code.\n**Watch out:** nothing\n[[LEDGER-SPLIT ${key} END function=${fn}]]`;
    const text = (fns: (string | undefined)[]) => `# Rules\n## What it does\nCounts.\n## How it works\nSlowly.\n## Functions\n${fns.map(entry).join("\n")}\n## Tried and rejected\nNone\n## Known limits\nNone`;
    if (needed.length > 1) await assert.rejects(forms.document(id, text(needed.slice(1))), /needs exactly one entry, found 0/);
    await forms.document(id, text(needed));
  });
  const long = (n: string): Piece => ({ name: n, file: n.startsWith("rule") ? "src/rules.ts" : "src/main.ts", code: `${n} ${"x".repeat(250)}` });
  const pieces = [...Array.from({ length: 32 }, (_, i) => long(`rule${i}`)), long("main"), { name: "tiny", file: "src/rules.ts", code: "1" }];
  const scan = async () => ({ pieces, links: [{ caller: pieces[32]!, called: pieces[0]! }], languages: ["TypeScript"], notes: [], checkedBy: "" });
  const jobs = createJobs({ ...w.deps, scan, records: createRecords(w.db), turn: async (job, message) => { w.said.push(message); await w.script(message, jobs.forms, job.id, w.folder); return { agentId: "a", error: null, tokensIn: 1, tokensOut: 1 }; } });
  const go = async (path: string) => { const id = await jobs.explain({ folder: w.folder, name: "rules", path, model: "m" }); await jobs.settled(id); return id; };
  await assert.rejects(go("sr"), /no scanned code in sr/);
  const one = await go("src/");
  assert.equal((await stage(one)).stage, "document ready");
  assert.equal((await stage(one)).task, "Explain src/rules.ts: 30 functions, 3 more in this file are left for a next job");
  assert.match(w.said[0]!, /Change nothing/);
  assert.match(w.said[0]!, /= rule0 in src\/rules\.ts \| used by: main\n.*= rule1 in src\/rules\.ts \| used by: nothing/);
  assert.doesNotMatch(w.said[0]!, /passed its check/);
  const page = (await jobs.page(one))!.map((b) => b.text).join("\n");
  assert.match(page, /Nothing was changed or tested/);
  assert.doesNotMatch(page, /## Proof|changed in this build|LEDGER-SPLIT/);
  await jobs.decideDocument(one, { approved: true, by: "S" });
  const projectId = (await stage(one)).project_id;
  const answers = createAnswers(w.db);
  assert.equal((await answers.explain(projectId, "rule3")).docStatus, "current");
  assert.equal((await answers.explain(projectId, "tiny")).docStatus, "not documented");
  assert.deepEqual(await answers.scopeStatus(projectId), []); // it is nobody's scope
  assert.deepEqual((await answers.browse(projectId)).map((f) => [f.n, f.told]), [[1, 0], [33, 30]]);
  const two = await go("");
  assert.match((await stage(two)).task, /rules\.ts: 3 functions$/);
  assert.match(w.said.at(-1)!, /= tiny in/); // however short, it gets its note
  await jobs.decideDocument(two, { approved: true, by: "S" });
  await assert.rejects(go("src/rules.ts"), /Everything in src\/rules\.ts is documented/);
  const three = await go("src");
  assert.match((await stage(three)).task, /main\.ts: 1 functions$/);
  await jobs.stop(three);
  await w.db.close();
});

test("several files in a row need nobody in between, and one that fails doesn't stop the rest", async () => {
  const { w } = await world(async () => {});
  const pieces: Piece[] = ["a", "b", "c", "d"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const scan = async () => ({ pieces, links: [], languages: ["TypeScript"], notes: [], checkedBy: "" });
  const again: boolean[] = [];
  const jobs = createJobs({ ...w.deps, scan, records: createRecords(w.db), turn: async (job, say, more) => {
    again.push(more);
    if (!job.task.includes("b.ts")) await jobs.forms.document(job.id, document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
  } });
  const first = await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 3 });
  const list = async () => (await jobs.list()).filter((j) => j.batch === first).reverse().map((j) => [j.task.slice(8, 12), j.stage]);
  while (!(await list())[2] || (await list())[2]![1] === "documenting") await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await list(), [["a.ts", "document ready"], ["b.ts", "stopped"], ["c.ts", "document ready"]]);
  assert.deepEqual(again, [false, false, true, true, false]);
  await jobs.settled((await jobs.list())[0]!.id);
  assert.match(w.told.at(-1)!, /document ready/);
  // What waits to be read isn't written twice, and a later job may start meanwhile.
  const fourth = await jobs.explain({ folder: w.folder, name: "x", path: "", model: "m" });
  await jobs.settled(fourth);
  assert.match((await jobs.list()).find((j) => j.id === fourth)!.task, /b\.ts/);
  await w.db.close();
});

test("documents can be approved without anybody, and the row of files goes on", async () => {
  const { w } = await world(async () => {});
  const pieces: Piece[] = ["a", "b"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const scan = async () => ({ pieces, links: [], languages: ["TypeScript"], notes: [], checkedBy: "" });
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say) => {
    await jobs.forms.document(job.id, document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
  } });
  await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 2 });
  for (let i = 0; i < 200 && !w.told.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(w.told, ["Finished."]);
  assert.deepEqual((await jobs.list()).map((j) => j.stage), ["done", "done"]);
  assert.equal((await createAnswers(w.db).notes((await jobs.list())[0]!.project_id)).count, 2);
});

test("a full pass explains everything again from the bottom up, ends with an overview, and leaves no old documents beside the new", async () => {
  const { w } = await world(async () => {});
  // main uses mid, mid uses low. "low" is used least, so only the order of calls puts it first.
  const pieces: Piece[] = ["main", "mid", "low", "x1", "x2"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const [main, mid, low, x1, x2] = pieces as [Piece, Piece, Piece, Piece, Piece];
  const links = [[main, mid], [mid, low], [x1, mid], [x2, main]].map(([caller, called]) => ({ caller: caller!, called: called! }));
  const scan = async () => ({ pieces, links, languages: ["TypeScript"], notes: [], checkedBy: "" });
  let pass = "first", fail = "";
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say) => {
    if (fail && job.task.includes(fail)) return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
    const whole = job.task.includes("whole project");
    await jobs.forms.document(job.id, whole ? `# Whole ${pass}\n## What it does\nx\n## How it works\nx\n## Functions\nNone\n## Tried and rejected\nNone\n## Known limits\nNone`
      : document(say.replace(/= \w+ in/, "= add in")).replace("prints 5", `${pass} note. More`).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
  } });
  const go = async (full: boolean) => {
    const before = w.told.length, id = await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 1000, full });
    for (let i = 0; i < 500 && w.told.length === before; i++) await new Promise((r) => setTimeout(r, 20));
    return (await jobs.list()).filter((j) => j.batch === id).reverse().map((j) => `${/^Explain (\w+)/.exec(j.task)![1]} ${j.stage}`);
  };
  const answers = createAnswers(w.db);
  assert.equal((await go(false)).length, 5);
  const project = (await jobs.list())[0]!.project_id;
  assert.equal((await answers.home(project)).overview, null);
  pass = "second";
  const second = await go(true);
  assert.deepEqual(second.slice(0, 2), ["low done", "mid done"]);
  assert.ok(second.indexOf("main done") < second.indexOf("x2 done"), second.join());
  assert.deepEqual([second.length, second.at(-1)], [6, "how done"]);
  const titles = async () => (await answers.documents()).map((d) => d.title);
  assert.deepEqual((await titles()).sort(), ["Sum", "Sum", "Sum", "Sum", "Sum", "Whole second"]);
  assert.equal((await answers.home(project)).overview, (await jobs.list())[0]!.id);
  const text = await answers.whole(project);
  assert.match(text, /### mid\.ts\nUses: low\.ts \(low\)\n- mid: second note\. Calls: low/);
  assert.match(await answers.whole(project, 150), /Left out, because there wasn't room: \d of 5 files/);
  const known = await answers.notesOn([(await answers.explain(project, "mid")).id]);
  assert.match(known[0]!.text, /second note/);
  // It takes the place of notes that are being written, but not of another full pass.
  const open = await createRecords(w.db).createExplaining({ projectId: project, model: "local", path: "", folder: w.folder, full: false }).catch(() => 0);
  assert.equal(open, 0); // nothing is missing
  await w.db.tx((q) => q("UPDATE jobs SET stage = 'paused', paused_stage = 'documenting' WHERE id = (SELECT max(id) FROM jobs)"));
  await assert.rejects(jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", full: true }), /already running, or is paused/);
  await w.db.tx((q) => q("UPDATE jobs SET full_pass = false WHERE id = (SELECT max(id) FROM jobs)"));
  const paused = (await jobs.list())[0]!.id;
  // One that fails keeps its old note and document, and a newer overview takes the place of the old one.
  pass = "third"; fail = "mid.ts";
  assert.ok((await go(true)).includes("mid stopped"));
  assert.equal((await jobs.list()).find((j) => j.id === paused)!.stage, "stopped");
  assert.match((await answers.explain(project, "mid")).explanation!, /second note/);
  assert.match((await answers.explain(project, "low")).explanation!, /third note/);
  assert.deepEqual((await titles()).sort(), ["Sum", "Sum", "Sum", "Sum", "Sum", "Whole third"]);
  await w.db.close();
});
