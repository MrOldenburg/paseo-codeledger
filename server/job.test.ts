import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createAnswers } from "./answers.ts";
import { openDb } from "./db.ts";
import { createJobs, type Jobs } from "./job.ts";
import { AWAY } from "./local.ts";
import { createRecords, type Piece } from "./records.ts";

const root = await mkdtemp(path.join(tmpdir(), "codeledger-job-"));
after(() => rm(root, { recursive: true }));
let n = 0;

/** A project of one script, and an agent that does what the test tells it to at each message. */
async function world(script: (say: string, forms: Jobs["forms"], id: number, folder: string) => Promise<string | void>) {
  const folder = path.join(root, `p${++n}`);
  await mkdir(folder);
  await writeFile(path.join(folder, "add.sh"), "echo 0");
  const file = path.join(root, `${n}.duckdb`);
  let db = await openDb(file);
  const told: string[] = [];
  const said: string[] = [];
  const scan = async () => {
    const code = await readFile(path.join(folder, "add.sh"), "utf8");
    return { pieces: [{ name: "add", file: "add.sh", code }], links: [], languages: ["Bash"], notes: [] };
  };
  const deps = { cancel: async () => {}, tell: (_: unknown, text: string) => void told.push(text) };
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
  const w = { deps, script, folder, told, said, jobs: make(), db, async restart() { await w.jobs.close(); await db.close(); w.db = db = await openDb(file); w.jobs = make(); await w.jobs.recover(); } };
  const stage = async (id: number) => (await w.jobs.list()).find((j) => j.id === id)!;
  return { w, stage };
}

const document = (say: string) => {
  const key = /LEDGER-SPLIT (\w+)/.exec(say)![1];
  const fn = /- (fn_\d+) = add/.exec(say)![1];
  return `# Sum\n## What it does\nAdds.\n## How it works\nPrints.\n## Functions\n[[LEDGER-SPLIT ${key} START function=${fn} type=fix tags=sum]]\n**What:** prints 5\n**Why:** asked\n**Watch out:** nothing\n[[LEDGER-SPLIT ${key} END function=${fn}]]\n## Tried and rejected\n[[LEDGER-SPLIT ${key} TRIED function=${fn}]]\n**Tried:** 4\n**Why rejected:** not 5\n[[LEDGER-SPLIT ${key} END function=${fn}]]\n## Known limits\nNone`;
};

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
  const scan = async () => ({ pieces, links: [{ caller: pieces[32]!, called: pieces[0]! }], languages: ["TypeScript"], notes: [] });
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
  assert.match((await stage(three)).task, /main\.ts: 1 function$/);
  await jobs.stop(three);
  await w.db.close();
});

test("several files in a row need nobody in between, and one that fails doesn't stop the rest", async () => {
  const { w } = await world(async () => {});
  const pieces: Piece[] = ["a", "b", "c", "d"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const scan = async () => ({ pieces, links: [], languages: ["TypeScript"], notes: [] });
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
  const scan = async () => ({ pieces, links: [], languages: ["TypeScript"], notes: [] });
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say) => {
    await jobs.forms.document(job.id, document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
  } });
  await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 2 });
  for (let i = 0; i < 200 && !w.told.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(w.told, ["Finished."]);
  assert.deepEqual((await jobs.list()).map((j) => j.stage), ["done", "done"]);
  assert.equal((await createAnswers(w.db).home((await jobs.list())[0]!.project_id)).told, 2);
});

test("a full pass explains everything again from the bottom up, ends with an overview, and leaves no old documents beside the new", async () => {
  const { w } = await world(async () => {});
  // main uses mid, mid uses low. "low" is used least, so only the order of calls puts it first.
  const pieces: Piece[] = ["main", "mid", "low", "x1", "x2"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const [main, mid, low, x1, x2] = pieces as [Piece, Piece, Piece, Piece, Piece];
  const links = [[main, mid], [mid, low], [x1, mid], [x2, main]].map(([caller, called]) => ({ caller: caller!, called: called! }));
  const scan = async () => ({ pieces, links, languages: ["TypeScript"], notes: [] });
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
  await w.db.tx((q) => q("UPDATE jobs SET stage = 'documenting' WHERE id = (SELECT max(id) FROM jobs)"));
  await assert.rejects(jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", full: true }), /being redone already/);
  await w.db.tx((q) => q("UPDATE jobs SET stage = 'paused', paused_stage = 'documenting', full_pass = false WHERE id = (SELECT max(id) FROM jobs)"));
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

test("a full pass can be paused, goes on where it was after a stop, and tries again what failed", async () => {
  const { w } = await world(async () => {});
  const pieces: Piece[] = ["a", "b", "c", "d"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  const scan = async () => ({ pieces, links: [], languages: ["TypeScript"], notes: [] });
  let hang = "c.ts", fail = "b.ts";
  const wrote: string[] = [];
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say, _, stop) => {
    const none = { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
    if (hang && job.task.includes(hang)) { if (!stop.aborted) await new Promise((r) => stop.addEventListener("abort", r)); return { ...none, error: "Stopped" }; }
    if (fail && job.task.includes(fail)) return none;
    wrote.push(/whole project/.test(job.task) ? "overview" : job.task.slice(8, 9));
    await jobs.forms.document(job.id, /whole project/.test(job.task) ? "# Whole\n## What it does\nx\n## How it works\nx\n## Functions\nNone\n## Tried and rejected\nNone\n## Known limits\nNone"
      : document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return none;
  } });
  const newest = async () => (await jobs.list())[0]!, until = async (ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 500, "it never came"); await new Promise((r) => setTimeout(r, 10)); } };
  const pass = (more: object = {}) => jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 1_000_000, full: true, ...more });
  const first = await pass(), records = createRecords(w.db);
  const project = (await newest()).project_id, far = async () => { const { done, total, failed } = await records.progress(await newest()); return [done, total, failed]; };
  await until(async () => (await newest()).task.includes("c.ts"));
  assert.deepEqual(await far(), [1, 4, 1]);
  assert.equal(await jobs.unfinished(project), null); // it is still running
  const told = w.told.length;
  await jobs.pause((await newest()).id);
  assert.deepEqual([(await newest()).stage, (await newest()).note, w.told.length], ["paused", "Paused by you", told]);
  assert.deepEqual(await jobs.interrupted(), []); // a person's pause isn't ended by itself
  await jobs.resume((await newest()).id); // at once, while the old run may still be closing
  assert.equal((await newest()).stage, "documenting");
  await jobs.stop((await newest()).id);
  await jobs.settled((await newest()).id);
  assert.deepEqual({ ...(await jobs.unfinished(project)) }, { of: "functions", done: 1, total: 4, failed: 1, complete: false });
  // On again: what is done stays done.
  hang = "";
  await pass({ goOn: true });
  await until(async () => w.told.length > told);
  assert.deepEqual(wrote, ["a", "c", "d", "overview"]);
  assert.equal((await newest()).batch, first);
  assert.deepEqual({ ...(await jobs.unfinished(project)) }, { of: "functions", done: 3, total: 4, failed: 1, complete: true });
  fail = "";
  await pass({ goOn: true });
  await until(async () => wrote.length === 6 && (await newest()).stage === "done");
  assert.equal(await jobs.unfinished(project), null);
  assert.deepEqual(wrote.slice(4), ["b", "overview"]);
  // One that a restart cut short is known, rests, and makes way for other work.
  hang = "a.ts";
  await pass();
  await until(async () => (await newest()).task.includes("a.ts"));
  await jobs.close();
  await jobs.recover();
  assert.deepEqual((await jobs.interrupted()).map((j) => j.id), [(await newest()).id]);
  await jobs.clearResting(project);
  assert.equal((await newest()).stage, "stopped");
  await w.db.close();
});

test("a coding job from an older version is ended, and its record stays", async () => {
  const { w, stage } = await world(async () => {});
  const project = await createRecords(w.db).openProject({ name: "old", folder: w.folder, language: "Bash" });
  await w.db.tx(async (q) => {
    await q("INSERT INTO agent_runs (id, project_id, agent, task) VALUES (9001, $1, 'claude', 'Build it')", [project]);
    await q("INSERT INTO jobs (id, project_id, run_id, model, stage) VALUES (9002, $1, 9001, 'm', 'commands ready')", [project]);
  });
  await w.restart();
  assert.deepEqual([(await stage(9002)).stage, (await stage(9002)).task], ["stopped", "Build it"]);
  await w.db.close();
});

test("when the next file can't be started, the person hears of it, and it can go on later", async () => {
  const { w } = await world(async () => {});
  const pieces: Piece[] = ["a", "b"].map((n) => ({ name: n, file: `${n}.ts`, code: n + "x".repeat(250) }));
  let scans = 0, touch = true;
  const scan = async () => { if (++scans === 2) throw new Error("the disk is gone"); return { pieces, links: [], languages: ["TypeScript"], notes: [] }; };
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say) => {
    if (touch) await writeFile(path.join(w.folder, job.task.slice(8, 9)), ""); // so that the code is read again
    await jobs.forms.document(job.id, document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error: null, tokensIn: 0, tokensOut: 0 };
  } });
  await jobs.settled(await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 1_000_000, full: true }));
  assert.match(w.told.at(-1)!, /stopped early: the disk is gone/);
  const left = await jobs.unfinished((await jobs.list())[0]!.project_id);
  assert.deepEqual([left!.done, left!.total, left!.complete], [1, 2, false]);
  // It goes on. Code that stays the same isn't read again for each file.
  touch = false;
  await new Promise((r) => setTimeout(r, 20));
  const before = w.told.length;
  await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local", files: 1_000_000, full: true, goOn: true });
  for (let i = 0; i < 200 && w.told.length === before; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(scans, 3);
  await w.db.close();
});

test("notes a silent server cut short rest without a word, and go on when they are taken up again", async () => {
  const { w, stage } = await world(async () => {});
  const scan = async () => ({ pieces: [{ name: "a", file: "a.ts", code: "a" }], links: [], languages: ["TypeScript"], notes: [] });
  let error: string | null = `${AWAY}. It was silent for 10 minutes.`;
  const jobs = createJobs({ ...w.deps, approveUnread: true, scan, records: createRecords(w.db), turn: async (job, say) => {
    if (!error) await jobs.forms.document(job.id, document(say.replace(/= \w+ in/, "= add in")).replace(/TRIED[^]*?END function=\w+\]\]/, "").replace(/\[\[LEDGER-SPLIT \w+ (?=\n)/, "None"));
    return { agentId: null, error, tokensIn: 0, tokensOut: 0 };
  } });
  const id = await jobs.explain({ folder: w.folder, name: "x", path: "", model: "local" });
  await jobs.settled(id);
  assert.deepEqual([(await stage(id)).stage, w.told, (await jobs.interrupted()).map((j) => j.id)], ["paused", [], [id]]);
  error = null;
  await jobs.resume(id);
  await jobs.settled(id);
  assert.equal((await stage(id)).stage, "done");
  await w.db.close();
});

test("the model on this PC gets no more at once than the person set, and a changed limit counts from the next note", async () => {
  const { w } = await world(async () => {});
  const scan = async () => ({ pieces: Array.from({ length: 12 }, (_, i): Piece => ({ name: `f${i}`, file: "a.ts", code: "x".repeat(1000 + i) })), links: [], languages: ["TypeScript"], notes: [] });
  let most = { functions: 3, code: 25_000 };
  const jobs = createJobs({ ...w.deps, scan, most: () => most, records: createRecords(w.db), turn: async () => ({ agentId: null, error: "enough", tokensIn: 0, tokensOut: 0 }) });
  const tasks: string[] = [], records = createRecords(w.db);
  for (const next of [most, { functions: 5, code: 25_000 }, { functions: 5, code: 2500 }]) {
    most = next;
    const id = await jobs.explain({ folder: w.folder, name: "x", path: "a.ts", model: "local" });
    await jobs.settled(id);
    const job = (await jobs.list()).find((j) => j.id === id)!;
    assert.equal(await records.functionsInFile(job.output_id!), 12); // also those left for later
    tasks.push(job.task);
  }
  assert.deepEqual(tasks.map((t) => /: (\d+) functions/.exec(t)?.[1]), ["3", "5", "2"]);
});

test("a note the model on this PC can't write doesn't keep the project waiting, also not one an older version paused", async () => {
  const { w, stage } = await world(async () => {});
  const go = async (model: string) => { const id = await w.jobs.explain({ folder: w.folder, name: "x", path: "add.sh", model }); await w.jobs.settled(id); return id; };
  const failed = await go("local");
  assert.equal((await stage(failed)).stage, "stopped");
  const claude = await go("sonnet"); // that one may have run into something a person can solve
  assert.equal((await stage(claude)).stage, "paused");
  await w.restart();
  assert.equal((await stage(claude)).stage, "paused");
  await w.db.tx((q) => q("UPDATE jobs SET model = 'local' WHERE id = $1", [claude]));
  await w.restart();
  assert.equal((await stage(claude)).stage, "stopped");
});
