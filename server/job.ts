import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Outcome, runCommand } from "./command.ts";
import { buildPage } from "./page.ts";
import { LOCAL, LOCAL_MOST } from "./local.ts";
import { MAX_TRIES, type Item, type JobRow, type Parts, type Records, waits } from "./records.ts";
import type { scanCode } from "./scan.ts";
import { putAllBack, swapIn, withOldTest } from "./swap.ts";

// The process lives here. The agent only hands in forms; which step comes next is never its choice.
//
//   scoping -> scope ready (you) -> testing -> proving -> building -> checking -> documenting -> document ready (you) -> done
//                                      ^          |          ^            |-> check by hand (you)
//                                      +- a test  +          +- failed ---+-> stopped, after three tries
//                                         that proves nothing
//
// Before proving and before checking, a command nobody approved makes it wait: commands ready (you).
// A job that only explains code starts at documenting.

export type Plan = {
  prepare: string;
  tests: { item: string; name: string; command: string; source: string[]; minutes: number; /** Why it passes before the build already: it guards something that must stay as it is. */ guard?: string }[];
  byHand: { item: string; why: string }[];
};
type Forms = {
  scope: { goal: string; outOfScope: string; items: Item[]; commands: string[] };
  tests: Plan;
  build: { whatChanged: string; why: string; knownGaps: string };
};
export type Turn = { agentId: string | null; error: string | null; tokensIn: number; tokensOut: number };
export type Deps = {
  records: Records;
  scan: typeof scanCode;
  /** Sends a message to the job's agent, making the agent first if there is none, and waits until it has finished answering. */
  turn: (job: JobRow, message: string, again: boolean, stop: AbortSignal) => Promise<Turn>;
  cancel: (agentId: string) => Promise<void>;
  /** The subagents Paseo saw this agent start. */
  subagents: (agentId: string) => Promise<{ id: string; task: string; model?: string }[]>;
  /** A folder outside every project, for what must survive a crash. */
  swaps: string;
  /** Tells the person that it is their turn. */
  tell: (job: JobRow, text: string) => void;
  /** Documents are approved without anybody reading them. A team would want a person to. */
  approveUnread?: boolean;
};

const AGENT_STAGES: Record<string, string> = {
  scoping: "ledger_submit_scope", testing: "ledger_submit_tests", building: "ledger_submit_build", documenting: "ledger_submit_document",
};
export const ENDED = ["done", "stopped"];
const NUDGES = 2;
const BOUNCES = 5; // builds in a row that don't even compile
const REWRITES = 3; // times the tests may turn out to prove nothing

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const listed = (json: string | null) => (json ? (JSON.parse(json) as string[]) : []);
/** What the person must approve before it runs, letter by letter. */
export function unapproved(job: Pick<JobRow, "plan" | "allowed">) {
  const plan = JSON.parse(job.plan!) as Plan, allowed = listed(job.allowed);
  return [...new Set([plan.prepare, ...plan.tests.map((t) => t.command)])].filter((c) => c.trim() && !allowed.includes(c));
}
/** The commands that wait for the person's word now. */
export const toApprove = (job: JobRow) => (job.stage === "scope ready" ? listed(job.asked) : job.stage === "commands ready" ? unapproved(job) : []);
/** Characters that can't be seen, or that turn the text around, would show the person another command than the one that runs. */
const readable = (commands: string[]) => { for (const c of commands) check(!/[^\P{C}\n\t]/u.test(c), `This command has invisible characters in it: ${JSON.stringify(c)}`); };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createJobs({ records, scan, turn, cancel, tell, subagents, swaps, approveUnread }: Deps) {
  const driving = new Map<number, { stop: AbortController; done: Promise<void> }>();
  const reports = new Map<number, Forms["build"]>(); // handed in, not yet checked

  async function find(id: number) {
    const job = (await records.jobs()).find((j) => j.id === id);
    check(job, `There is no job ${id}`);
    return job;
  }
  async function at(id: number, ...stages: string[]) {
    const job = await find(id);
    check(stages.includes(job.stage), `Not possible now: the job is at "${job.stage}"`);
    return job;
  }

  async function save(job: JobRow, runId?: number) {
    const { pieces, links } = await scan(job.folder, true);
    return records.recordScan({ projectId: job.project_id, runId, pieces, links });
  }

  /** What a test consists of: its command, and the files or functions that hold it. Any change makes a new version. */
  async function testText(job: JobRow, t: Plan["tests"][number]) {
    const lines = [t.command];
    const parts: Parts = { command: t.command, minutes: t.minutes, sources: [] };
    for (const s of t.source) {
      const file = path.resolve(job.folder, s);
      if (file.startsWith(job.folder + path.sep) && existsSync(file)) {
        const code = await readFile(file, "utf8");
        lines.push(`--- ${s}\n${code}`);
        parts.sources.push({ source: s, file: path.relative(job.folder, file), whole: true, code: [code] });
      } else {
        const code = await records.codeOf(job.project_id, s);
        check(code.length, `Test "${t.name}": "${s}" is neither a file in the project nor the full name of a function`);
        lines.push(`--- ${s}\n${code.map((c) => c.code).join("\n")}`);
        parts.sources.push({ source: s, file: [...new Set(code.map((c) => c.file))].join(" and "), whole: false, code: code.map((c) => c.code) });
      }
    }
    return { code: lines.join("\n"), parts };
  }

  /** Runs what comes before the tests, and then each test. Without a prepared build no test means anything. */
  async function runTests(job: JobRow, prepare: string, tests: { command: string; minutes: number }[], stop: AbortSignal, each: (i: number, ran: Outcome) => Promise<unknown>) {
    // The last gate, whichever way it came here.
    for (const c of [prepare, ...tests.map((t) => t.command)]) check(!c.trim() || listed(job.allowed).includes(c), `Nobody approved this command: ${c}`);
    const made = prepare.trim() ? await runCommand(prepare, job.folder, 30, stop) : null;
    for (const [i, t] of tests.entries()) {
      if (stop.aborted) return false;
      const ran: Outcome = made && made.result !== "passed" ? { ...made, output: `Preparing failed, so the test didn't run.\n${made.output}` } : await runCommand(t.command, job.folder, t.minutes, stop);
      if (stop.aborted) return false;
      await each(i, ran);
    }
    return true;
  }

  /** A test that passes before anything is built says nothing when it passes afterwards. */
  async function proveTests(job: JobRow, stop: AbortSignal) {
    const plan = JSON.parse(job.plan!) as Plan;
    const { items } = await records.scope(job.scope_id!);
    const wrong: string[] = [];
    const whole = await runTests(job, plan.prepare, plan.tests, stop, async (i, ran) => {
      const t = plan.tests[i]!;
      const testId = await records.saveTest({ projectId: job.project_id, runId: job.run_id, name: t.name, ...(await testText(job, t)) });
      await records.recordSideRun({ runId: job.run_id, kind: "before the build", itemId: items.find((x) => x.key === t.item)!.id, testId, result: ran.result, error: ran.output || undefined, guard: t.guard });
      const end = ran.output.slice(-600);
      if (ran.output.startsWith("Preparing failed")) wrong.push(`"${t.name}" couldn't run: ${end}`);
      else if (ran.result === "could not check") wrong.push(`"${t.name}" couldn't run: ${end}`);
      else if (t.guard && ran.result === "failed") wrong.push(`"${t.name}" is said to pass already, but it fails: ${end}`);
      else if (!t.guard && ran.result === "passed") wrong.push(`"${t.name}" passes already, though nothing is built yet, so it proves nothing. Make it check what is missing now. If it only guards something that must stay as it is, say so in "guard".`);
    });
    if (!whole) return;
    await records.updateJob(job.id, wrong.length ? { stage: "testing", note: `The tests were run before the build.\n${[...new Set(wrong)].join("\n")}` } : { stage: "building", note: "" });
  }

  /** A test that was changed on the way may have been made easier. So the one that was seen to fail runs on the new code too, and the person sees both. */
  async function runOldTests(job: JobRow, plan: Plan, outputId: number, items: { id: number; key: string }[], now: { testId: number; parts: Parts }[], stop: AbortSignal) {
    const changed: { itemId: number; testId: number; parts: Parts }[] = [];
    const files: Parameters<typeof swapIn>[3] = new Map();
    for (const [i, t] of plan.tests.entries()) {
      const old = await records.provenTest(job.run_id, t.name);
      if (!old || old.id === now[i]!.testId) continue;
      const itemId = items.find((x) => x.key === t.item)!.id;
      try {
        const parts = await records.testParts(old.id);
        check(parts, "Its text wasn't kept");
        check(listed(job.allowed).includes(parts.command), "Nobody approved its command");
        await withOldTest(job.folder, now[i]!.parts, parts, files);
        changed.push({ itemId, testId: old.id, parts });
      } catch (error) {
        await records.recordSideRun({ runId: job.run_id, kind: "old test", outputId, itemId, testId: old.id, result: "could not check", error: message(error) });
      }
    }
    if (!changed.length) return;
    const putBack = await swapIn(swaps, `job-${job.id}`, job.folder, files);
    try {
      await runTests(job, files.size ? plan.prepare : "", changed.map((c) => c.parts), stop, (i, ran) =>
        records.recordSideRun({ runId: job.run_id, kind: "old test", outputId, itemId: changed[i]!.itemId, testId: changed[i]!.testId, result: ran.result, error: ran.output || undefined }));
    } finally {
      await putBack();
    }
    // What was prepared for the old tests must not be left standing as the finished build.
    if (files.size && plan.prepare.trim() && !stop.aborted) {
      const again = await runCommand(plan.prepare, job.folder, 30, stop);
      if (!stop.aborted) check(again.result === "passed", `Preparing again after the old tests failed: ${again.output}`);
    }
  }

  // ---- the check ----

  async function checkBuild(job: JobRow, stop: AbortSignal) {
    let changed: number[];
    try {
      ({ changed } = await save(job, job.run_id));
    } catch (error) {
      // Not one of the three tries: there is no build to judge yet.
      return records.updateJob(job.id, { stage: "building", note: `The code can't be checked: ${message(error)}` });
    }
    const report = reports.get(job.id) ?? { whatChanged: "Checked again after a pause", why: "The check was interrupted", knownGaps: "See the earlier report" };
    const plan = JSON.parse(job.plan!) as Plan;
    const texts = await Promise.all(plan.tests.map((t) => testText(job, t)));
    // A check that was cut short goes on with the same build, so that it doesn't cost a second try.
    const before = job.output_id ? await records.buildResults(job.output_id) : null;
    const cutShort = !changed.length && before?.items.some((i) => i.result === "not checked" && plan.tests.some((t) => t.item === i.key));
    const outputId = cutShort ? job.output_id! : await records.recordBuild({ runId: job.run_id, scopeId: job.scope_id!, location: job.folder, ...report });
    reports.delete(job.id);
    await records.updateJob(job.id, { output_id: outputId });
    const { items } = await records.scope(job.scope_id!);
    const now: { testId: number; parts: Parts }[] = [];
    let good = true;
    const whole = await runTests(job, plan.prepare, plan.tests, stop, async (i, ran) => {
      const t = plan.tests[i]!;
      const testId = await records.saveTest({ projectId: job.project_id, runId: job.run_id, name: t.name, ...texts[i]! });
      now.push({ testId, parts: texts[i]!.parts });
      good &&= ran.result === "passed";
      await records.recordTestRun({
        outputId, itemId: items.find((x) => x.key === t.item)!.id, testId, result: ran.result, error: ran.result === "passed" ? undefined : ran.output || "No output",
      });
    });
    if (!whole) return;
    if (good) await runOldTests(job, plan, outputId, items, now, stop);
    if (stop.aborted) return;
    await judge(job.id, outputId);
  }

  async function judge(id: number, outputId: number) {
    const r = await records.buildResults(outputId);
    if (r.items.some((i) => i.result === "failed")) {
      if (r.tryNumber < MAX_TRIES) return records.updateJob(id, { stage: "building", note: "" });
      return end(id, "stopped", `Still failing after ${MAX_TRIES} tries: ${r.items.filter((i) => i.result === "failed").map((i) => i.key).join(", ")}. Start a new job, or change the scope.`);
    }
    if (r.items.some((i) => i.result !== "passed")) return records.updateJob(id, { stage: "check by hand", note: "" });
    const { splitKey } = await records.prepareDocument(outputId);
    await records.updateJob(id, { stage: "documenting", note: "", split_key: splitKey });
  }

  async function end(id: number, stage: "done" | "stopped", note: string) {
    const job = await find(id);
    await records.updateJob(id, { stage, note });
    await records.setRunStatus(job.run_id, stage === "done" ? "finished" : "stopped");
  }

  async function seen(job: JobRow) {
    if (job.agent_id) await records.noteSubagents(job.run_id, await subagents(job.agent_id).catch((e) => (console.error("[subagents]", e), [])));
  }
  /** No step ends while a subagent's work stands unexplained. */
  async function reported(job: JobRow) {
    await seen(job);
    const open = (await records.subagents(job.run_id)).filter((s) => !s.type);
    check(!open.length, `First hand in ledger_report_subagent for: ${open.map((s) => `${s.id} (${s.task})`).join(", ")}`);
  }

  // ---- what the agent is told ----

  async function prompt(job: JobRow): Promise<string> {
    const back = job.note ? `\n\nSent back: ${job.note}` : "";
    if (job.stage === "scoping")
      return `You are the coding agent of a job that runs in fixed steps. The platform decides the steps, runs every test itself and records the results. Each step ends when you hand in its form with a tool; then stop and wait for the next message.
You can read and edit files. You can't run commands: use ledger_compile to see whether the code compiles, and ledger_code to look up a function before changing it. Read only what this job needs: ask ledger_code for the smallest answer that helps, and open parts of a file rather than all of it.

The job: ${job.task}

Step 1, scope. Read what you need, but change no files yet. Hand in ledger_submit_scope: the goal, what is out of scope, and the items. Every item says what must be true, how it is checked and an exact pass condition. Keep it small: only what the job asks for. Prefer checks a command can do (it passes when its exit code is 0) over checks by hand.
In "commands", list every command the platform will have to run for this, letter by letter as you will hand it in at step 2: what prepares the build, and each test. The person approves them together with the scope, and any other command makes the job wait for them again. So decide now what the test files will be called, and keep the commands short and plain.

Do the work yourself where you can. If you do start a subagent, hand in ledger_report_subagent for it: what it found, and whether you used that.${back}`;
    const scope = await records.scope(job.scope_id!);
    const items = scope.items.map((i) => `- ${i.key}: ${i.description} | checked by: ${i.howChecked} | passes when: ${i.passCondition}`).join("\n");
    const approved = `Approved commands, letter by letter:\n${listed(job.allowed).map((c) => `- ${JSON.stringify(c)}`).join("\n") || "- none"}\nUse these where you can. Any other makes the job wait until a person approves it.`;
    if (job.stage === "testing")
      return `The scope is approved:\n${items}\nOut of scope: ${scope.outOfScope}\n\nStep 2, tests. Write what is missing to test this, before building anything. Then hand in ledger_submit_tests: one or more commands for every item, or a reason why a person has to check it. The platform runs them once before the build, and every one must fail then, because what it checks isn't there yet. Only a test that guards something that must stay as it is may pass already: say why in "guard". In "source", name only the files or functions the test itself lives in, never the code it tests, so that later changes to the test are seen. "prepare_command" runs once before the tests, for example to build.\n\n${approved}${back}`;
    if (job.stage === "building") {
      const old = job.output_id ? await records.buildResults(job.output_id) : null;
      const failed = old?.items.filter((i) => i.result === "failed").map((i) => `### ${i.key} (passes when: ${i.passCondition})\n${i.error}`).join("\n\n");
      return `Step 3, build. ${old ? `Try ${old.tryNumber} of ${MAX_TRIES} failed. Only these items are still wrong:\n\n${failed}\n\nFind the cause before changing anything.` : "Write the code that makes the tests pass."} Stay inside the scope:\n${items}\nOut of scope: ${scope.outOfScope}\n\nWhen ledger_compile says it compiles, hand in ledger_submit_build. You have ${MAX_TRIES} tries in all. If a test itself is wrong, you may correct it with ledger_submit_tests. The platform then also runs the old test on your code, and the person sees both results. ${approved}${back}`;
    }
    const p = await records.prepareDocument(job.output_id!);
    const key = job.split_key!;
    const explains = job.kind === "explain";
    const opening = explains
      ? `You document code that exists already, so that people and agents can look it up. Change nothing: you can only read, and you can't run commands.

${job.task}

Read that file, in parts if it is long. Who uses each function stands in the list below, so don't look that up. Where a purpose still isn't clear, ask ledger_code for the code of one user, or look for a mention in the project's own notes; don't read other files in full. Don't start subagents. Write only what the code, its comments or those notes show. If the reason for something isn't written anywhere and doesn't follow from how it is used, write "Not stated in the code." instead of guessing. If a comment and the code disagree, or something looks like a fault, say so in Watch out and under "## Known limits"; don't call it a fault unless you followed it through.`
      : "The build passed its check.";
    return `${opening}

${explains ? "Hand it in" : "Step 4, document it"} with ledger_submit_document. Write one Markdown document: a "# " title, then exactly these headings in this order: "## What it does", "## How it works", "## Functions", "## Tried and rejected", "## Known limits". Be short and concrete, for somebody who has never seen this code.

Under "## Functions", each function listed below gets exactly one entry between two mark lines, each alone on its line:
[[LEDGER-SPLIT ${key} START function=fn_1 type=fix tags=some-tag,other-tag]]
**What:** ...
**Why:** ...
**Watch out:**
- ...
[[LEDGER-SPLIT ${key} END function=fn_1]]
What says what the function does as it is, and Why the reason it exists. Write them for somebody who never saw an earlier version, so without "now", "new" or "no longer"${explains ? "" : `; what this job changed belongs under "## What it does"`}. Watch out names what would break and how. The first sentence of What says it all by itself, in at most 20 words, because it is also shown alone in lists. Why is one or two sentences. Under Watch out, each warning is a list item of its own, one short sentence. Under "## How it works", write short paragraphs with a blank line between them, or a numbered list if things happen in an order. Put the full name of every function you mention in backquotes. Leave out what you could not run or see${explains ? "" : ": the platform adds the proof"}.
type is one of feature, fix, data, screen, connection, helper. Tags are lowercase words that somebody would search with to find this function, and that its name doesn't say${p.tags.length ? `. These exist; use one only if it means exactly this, else make your own: ${p.tags.join(", ")}` : ""}.
Functions that need an entry:
${p.functions.map((f) => `- ${f.mark} = ${f.name} in ${f.file}${f.usedBy ? ` | used by: ${f.usedBy}` : ""}`).join("\n") || "- none"}

${explains ? `Under "## Tried and rejected", write only the word None, unless a comment in the code tells of an attempt that was given up. Such an attempt` : `Under "## Tried and rejected", each attempt you gave up`} goes between these, naming every function it concerns, and nothing else stands there. If there were none, write only the word None.
[[LEDGER-SPLIT ${key} TRIED function=fn_1,fn_2]]
**Tried:** ...
**Why rejected:** ...
[[LEDGER-SPLIT ${key} END function=fn_1,fn_2]]
${(await records.failures(job.run_id)).map((f) => `\nFor your memory, try ${f.try}, ${f.key} ${f.result}: ${f.error.slice(-400)}`).join("")}${back}`;
  }

  // ---- moving on ----

  async function run(id: number, stop: AbortSignal) {
    let last = "";
    let nudges = 0;
    let bounces = 0;
    let rewrites = 0;
    for (;;) {
      const job = await find(id);
      if (stop.aborted) return;
      if (["checking", "proving"].includes(job.stage) && unapproved(job).length) {
        await records.updateJob(id, { stage: "commands ready", paused_stage: job.stage });
        return tell(job, "Your turn: approve the commands.");
      }
      if (job.stage === "checking") {
        await checkBuild(job, stop);
        last = "";
        if ((await find(id)).note.startsWith("The code can't be checked") && ++bounces >= BOUNCES) return pause(id, "The code still can't be checked after several attempts");
        continue;
      }
      if (job.stage === "proving") {
        await proveTests(job, stop);
        last = "";
        const then = await find(id);
        if (then.stage === "testing" && ++rewrites >= REWRITES) return pause(id, then.note);
        continue;
      }
      const tool = AGENT_STAGES[job.stage];
      if (!tool) {
        const unread = approveUnread && job.stage === "document ready";
        if (unread) {
          await records.decideDocument(job.document_id!, { approved: true, by: "CodeLedger", note: "Approved automatically, unread" });
          await end(id, "done", "");
        }
        if (waits(job) && (await next(job))) return;
        if (job.stage !== "paused") tell(job, unread || job.stage === "done" ? "Finished." : job.stage === "stopped" ? job.note : `Your turn: ${job.stage}.`);
        return;
      }
      if (last === job.stage && ++nudges > NUDGES) {
        if (!job.more) return pause(id, `The agent stopped without handing in ${tool}`);
        // One file that doesn't work out must not cost the rest of the night.
        await end(id, "stopped", "No usable document after three attempts. Went on with the next file.");
        if (!(await next(job))) tell(job, "Finished, but the last file didn't work out.");
        return;
      }
      if (last !== job.stage) nudges = 0;
      const text = last === job.stage ? `This step isn't finished: call ${tool}. If something keeps you from it, say so in that form.` : await prompt(job);
      last = job.stage;
      const again = text.startsWith("This step isn't finished");
      const done = await turn(job, text, again, stop);
      await records.updateJob(id, { agent_id: done.agentId });
      await records.addTokens(job.run_id, done.tokensIn, done.tokensOut);
      // A plan limit or a lost connection is not a failed try.
      if (done.error && !stop.aborted && (await find(id)).stage === last) return pause(id, done.error);
    }
  }
  async function pause(id: number, why: string) {
    const job = await find(id);
    if (ENDED.includes(job.stage) || job.stage === "paused") return;
    await records.updateJob(id, { stage: "paused", paused_stage: job.stage, note: why });
    await records.setRunStatus(job.run_id, "paused");
    tell(job, `Paused: ${why}`);
  }
  /** The next file of a row of them. False when there is none. */
  async function next(job: JobRow) {
    if (!job.more) return false;
    const { pieces, links } = await scan(job.folder); // it may have been edited in the meantime
    await records.recordScan({ projectId: job.project_id, pieces, links });
    try {
      drive(await explaining({ projectId: job.project_id, model: job.model, path: job.path ?? "", folder: job.folder, more: job.more - 1, batch: job.batch, full: job.full_pass }));
      return true;
    } catch (error) {
      if (/^Everything in/.test(message(error))) return false;
      throw error;
    }
  }
  async function explaining(j: Parameters<Records["createExplaining"]>[0]) {
    const id = await records.createExplaining({ ...j, most: j.model === LOCAL ? LOCAL_MOST : undefined });
    await records.updateJob(id, { split_key: (await records.prepareDocument((await find(id)).output_id!)).splitKey });
    return id;
  }
  function drive(id: number) {
    if (driving.has(id)) return;
    const stop = new AbortController();
    const done = run(id, stop.signal)
      .catch((error) => (stop.signal.aborted ? undefined : pause(id, message(error))))
      .catch((error) => console.error(`[job ${id}]`, error))
      .finally(() => driving.delete(id));
    driving.set(id, { stop, done });
  }

  return {
    list: () => records.jobs(),
    /** Resolves when nothing is moving any more: it is somebody's turn, or the job ended. */
    settled: (id: number) => driving.get(id)?.done ?? Promise.resolve(),

    async start(j: { folder: string; name: string; task: string; model: string }) {
      check(j.task.trim(), "Say what the job is");
      const found = await scan(j.folder); // before the job, so that edits made earlier aren't credited to it
      const projectId = await records.openProject({ name: j.name, folder: j.folder, language: found.languages.join(", ") });
      check(!(await records.jobs()).some((o) => o.project_id === projectId && !ENDED.includes(o.stage) && !waits(o)), "This project already has an open job. Finish or stop it first.");
      await records.recordScan({ projectId, pieces: found.pieces, links: found.links });
      const runId = await records.startRun({ projectId, agent: "claude", model: j.model, task: j.task });
      const id = await records.createJob({ projectId, runId, model: j.model });
      drive(id);
      return id;
    },

    /** Documents code that is there already: one file of this folder at a time, or a part of it. Nothing is built, tested or changed. */
    async explain(j: { folder: string; name: string; path: string; model: string; files?: number; /** Again, with what is known by now. */ full?: boolean }) {
      // It covers all that a row of notes would still write, so it takes that one's place. What is written stays.
      if (j.full) for (const o of await records.jobs()) if (o.folder === j.folder && o.kind === "explain" && !ENDED.includes(o.stage) && !waits(o)) {
        check(!o.full_pass, "A full pass of this project is already running, or is paused. It stands under Jobs.");
        await this.stop(o.id);
        await this.settled(o.id);
      }
      const found = await scan(j.folder);
      const projectId = await records.openProject({ name: j.name, folder: j.folder, language: found.languages.join(", ") });
      await records.recordScan({ projectId, pieces: found.pieces, links: found.links });
      const id = await explaining({ projectId, model: j.model, path: j.path, folder: j.folder, more: (j.files ?? 1) - 1, full: j.full });
      drive(id);
      return id;
    },

    async decideScope(id: number, d: { approved: boolean; by: string; note?: string }) {
      const job = await at(id, "scope ready");
      await records.decideScope(job.scope_id!, d);
      await records.updateJob(id, d.approved ? { stage: "testing", note: "", allowed: job.asked } : { stage: "scoping", note: d.note! });
      drive(id);
    },
    /** Commands that weren't in the approved scope. A no goes back to the agent. */
    async decideCommands(id: number, d: { approved: boolean; note?: string }) {
      const job = await at(id, "commands ready");
      check(d.approved || d.note?.trim(), "Say what is wrong");
      const open = unapproved(job), proving = job.paused_stage === "proving";
      await records.updateJob(id, d.approved
        ? { stage: job.paused_stage!, paused_stage: null, allowed: JSON.stringify([...listed(job.allowed), ...open]) }
        : { stage: proving ? "testing" : "building", paused_stage: null, note: `The person did not approve these commands:\n${open.join("\n")}\nTheir reason: ${d.note}\nHand in ledger_submit_tests again with others.` });
      drive(id);
    },
    async decideDocument(id: number, d: { approved: boolean; by: string; note?: string }) {
      const job = await at(id, "document ready");
      check(d.approved || !(await records.jobs()).some((o) => o.id !== id && o.project_id === job.project_id && !ENDED.includes(o.stage) && !waits(o)), "Another job is working in this project. Send this back when that one is finished.");
      await records.decideDocument(job.document_id!, d);
      if (d.approved) return end(id, "done", "");
      await records.updateJob(id, { stage: "documenting", note: d.note! });
      drive(id);
    },
    /** The person's word on an item no test could settle. */
    async checkByHand(id: number, c: { item: string; passed: boolean; by: string; note?: string }) {
      const job = await at(id, "check by hand");
      const open = (await records.buildResults(job.output_id!)).items.filter((i) => i.key === c.item && i.result !== "passed");
      check(open.length, `${c.item} isn't waiting for a check`);
      check(c.passed || c.note?.trim(), "Say what is wrong");
      for (const i of open)
        await records.recordTestRun({ outputId: job.output_id!, itemId: i.itemId, testId: i.testId ?? undefined, result: c.passed ? "passed" : "failed", error: c.passed ? undefined : c.note, decidedBy: c.by });
      if ((await records.buildResults(job.output_id!)).items.some((i) => i.result === "not checked" || i.result === "could not check")) return;
      await judge(id, job.output_id!);
      drive(id);
    },
    async resume(id: number) {
      const job = await at(id, "paused");
      await records.setRunStatus(job.run_id, "running");
      await records.updateJob(id, { stage: job.paused_stage!, paused_stage: null, note: "" });
      drive(id);
    },
    async stop(id: number) {
      const job = await find(id);
      check(!ENDED.includes(job.stage), "This job has already ended");
      const moving = driving.get(id);
      moving?.stop.abort();
      await end(id, "stopped", "Stopped by you. The code stays as it is now.");
      if (moving && job.agent_id) await cancel(job.agent_id).catch(() => {});
    },
    /** After a restart nothing is moving, whatever the records say. */
    async recover() {
      await putAllBack(swaps);
      for (const job of await records.jobs()) if (AGENT_STAGES[job.stage] || ["checking", "proving"].includes(job.stage)) await pause(job.id, "Paseo was restarted");
    },
    /** Before the plugin closes: end running tests, change no records. */
    async close() {
      const all = [...driving.values()];
      for (const d of all) d.stop.abort();
      await Promise.race([Promise.all(all.map((d) => d.done)), new Promise((r) => setTimeout(r, 3000))]);
    },

    /** The document as the person reads it. */
    async page(id: number) {
      const job = await find(id);
      if (!job.document_id) return null;
      const p = await records.documentPage(job.document_id);
      return buildPage(p, await records.buildResults(p.outputId), await records.changedTests(job.run_id), await records.sideRuns(job.run_id, p.outputId), { in: job.tokens_in, out: job.tokens_out });
    },

    // ---- the agent's forms. What they throw is what the agent reads. ----
    forms: {
      async scope(id: number, f: Forms["scope"]) {
        const job = await at(id, "scoping");
        await reported(job);
        const { commands, ...scope } = f;
        readable(commands);
        const scopeId = await records.draftScope({ projectId: job.project_id, runId: job.run_id, ...scope });
        await records.updateJob(id, { stage: "scope ready", scope_id: scopeId, note: "", asked: JSON.stringify(commands.filter((c) => c.trim())) });
        return "Handed in. A person decides on it. Stop here.";
      },
      async tests(id: number, f: Plan) {
        const job = await at(id, "testing", "building");
        await reported(job);
        readable([f.prepare, ...f.tests.map((t) => t.command)]);
        const keys = (await records.scope(job.scope_id!)).items.map((i) => i.key);
        const named = [...f.tests.map((t) => t.item), ...f.byHand.map((b) => b.item)];
        for (const k of named) check(keys.includes(k), `The scope has no item ${k}`);
        for (const k of keys) check(named.includes(k), `${k} has no test, and no reason why a person must check it`);
        check(new Set(f.tests.map((t) => t.name)).size === f.tests.length, "Two tests have the same name");
        const both = f.byHand.find((b) => f.tests.some((t) => t.item === b.item));
        check(!both, `${both?.item} is both tested and checked by hand. Choose one, or split the item in a new scope.`);
        try {
          await save(job, job.run_id); // the tests just written, saved before any building
        } catch (error) {
          throw new Error(`The tests can't be saved: ${message(error)}`);
        }
        for (const t of f.tests) await records.saveTest({ projectId: job.project_id, runId: job.run_id, name: t.name, ...(await testText(job, t)) });
        await records.updateJob(id, { stage: job.stage === "testing" ? "proving" : "building", plan: JSON.stringify(f), ...(job.stage === "testing" ? { note: "" } : {}) });
        return job.stage === "testing" ? "Saved. The platform now runs them once before the build, after a person approved any new command. Stop here." : "Saved. Go on building.";
      },
      async build(id: number, f: Forms["build"]) {
        await reported(await at(id, "building"));
        for (const [name, text] of Object.entries(f)) check(text.trim(), `${name} is missing`);
        reports.set(id, f);
        await records.updateJob(id, { stage: "checking", note: "" });
        return "Handed in. Change nothing more: the platform now checks it. Stop here.";
      },
      async document(id: number, markdown: string) {
        const job = await at(id, "documenting");
        await reported(job);
        const documentId = await records.submitDocument({ outputId: job.output_id!, markdown, splitKey: job.split_key! });
        await records.updateJob(id, { stage: "document ready", document_id: documentId, note: "" });
        return "Handed in. Stop here.";
      },
      async compile(id: number) {
        const job = await find(id);
        const { checkedBy } = await scan(job.folder, true);
        return checkedBy ? `It compiles (${checkedBy}).` : "There is no compiler for this project's languages here, and no syntax errors were seen. The tests are the real check.";
      },
      async subagent(id: number, r: Parameters<Records["recordSubagentReport"]>[1] & { run: number }) {
        const job = await find(id);
        check(!ENDED.includes(job.stage), "This job has ended");
        await seen(job);
        const { run, ...report } = r;
        const all = await records.subagents(job.run_id);
        check(all.some((s) => s.id === run), `This job has no subagent ${run}. ${all.length ? `They are: ${all.map((s) => `${s.id} (${s.task})`).join(", ")}` : "It started none."}`);
        await records.recordSubagentReport(run, report);
        return "Saved.";
      },
    },
  };
}
export type Jobs = ReturnType<typeof createJobs>;
