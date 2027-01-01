import { stat } from "node:fs/promises";
import path from "node:path";
import { buildPage } from "./page.ts";
import { AWAY, LOCAL } from "./local.ts";
import { CUT_SHORT, type JobRow, type Records, waits } from "./records.ts";
import type { scanCode } from "./scan.ts";

// A job writes the notes of one file. Nothing is changed, built or run.
//
//   documenting -> document ready (you, or by itself) -> done

export type Turn = { agentId: string | null; error: string | null; tokensIn: number; tokensOut: number };
export type Deps = {
  records: Records;
  scan: (folder: string) => ReturnType<typeof scanCode>;
  /** Sends a message to whoever writes, and waits for the end of the answer. */
  turn: (job: JobRow, message: string, again: boolean, stop: AbortSignal) => Promise<Turn>;
  cancel: (agentId: string) => Promise<void>;
  /** Tells the person that it is their turn. */
  tell: (job: JobRow, text: string) => void;
  /** How much the model on this PC gets at once. */
  most?: () => { functions: number; code: number };
  /** Documents are approved without anybody reading them. A team would want a person to. */
  approveUnread?: boolean;
};

const TOOL = "ledger_submit_document";
export const ENDED = ["done", "stopped"];
/** A model is at it, rather than a person. */
export const moves = (stage: string) => stage === "documenting";
/** Notes that rest keep nobody from working: they go on where they were. */
export const rests = (j: { kind: string; stage: string }) => j.kind === "explain" && j.stage === "paused";
export const BY_YOU = "Paused by you", RESTARTED = "Paseo was restarted";
const GAVE_UP = "The agent stopped without handing in";
const NUDGES = 2;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createJobs({ records, scan, turn, cancel, tell, most, approveUnread }: Deps) {
  const driving = new Map<number, { stop: AbortController; done: Promise<void> }>();

  /** What the code files and their folders looked like at the last scan. */
  const seen = new Map<string, { project: number; files: string[]; times: string }>();
  const times = async (folder: string, files: string[]) => (await Promise.all(files.map((f) => stat(path.join(folder, f)).then((s) => s.mtimeMs, () => 0))));
  /** Reads the code again, but only if something has changed: for a big project that takes longer than writing a note. */
  async function refresh(folder: string, name: string) {
    const known = (await records.projects()).find((p) => p.folder === folder)?.id, before = seen.get(folder);
    if (known && before?.project === known && before.times === (await times(folder, before.files)).join()) return known;
    const began = Date.now(), found = await scan(folder);
    const project = await records.openProject({ name, folder, language: found.languages.join(", ") });
    await records.recordScan({ projectId: project, pieces: found.pieces, links: found.links });
    // With all folders above them, whose times tell of new files.
    const files = new Set<string>(["."]);
    for (const p of found.pieces) for (let f = p.file; f !== "." && !files.has(f); f = path.dirname(f)) files.add(f);
    const now = await times(folder, [...files]);
    if (now.every((t) => t < began)) seen.set(folder, { project, files: [...files], times: now.join() }); else seen.delete(folder); // changed during the scan
    return project;
  }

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

  async function end(id: number, stage: "done" | "stopped", note: string) {
    const job = await find(id);
    await records.updateJob(id, { stage, note });
    await records.setRunStatus(job.run_id, stage === "done" ? "finished" : "stopped");
  }

  // ---- what it is told ----

  async function prompt(job: JobRow): Promise<string> {
    const back = job.note ? `\n\nSent back: ${job.note}` : "";
    const p = await records.prepareDocument(job.output_id!);
    const key = job.split_key!;
    return `You document code that exists already, so that people and agents can look it up. Change nothing: you can only read, and you can't run commands.

${job.task}

Read that file, in parts if it is long. Who uses each function stands in the list below, so don't look that up. Where a purpose still isn't clear, ask ledger_code for the code of one user, or look for a mention in the project's own notes; don't read other files in full. Don't start subagents. Write only what the code, its comments or those notes show. If the reason for something isn't written anywhere and doesn't follow from how it is used, write "Not stated in the code." instead of guessing. If a comment and the code disagree, or something looks like a fault, say so in Watch out and under "## Known limits"; don't call it a fault unless you followed it through.

Hand it in with ledger_submit_document. Write one Markdown document: a "# " title, then exactly these headings in this order: "## What it does", "## How it works", "## Functions", "## Tried and rejected", "## Known limits". Be short and concrete, for somebody who has never seen this code.

Under "## Functions", each function listed below gets exactly one entry between two mark lines, each alone on its line:
[[LEDGER-SPLIT ${key} START function=fn_1 type=fix tags=some-tag,other-tag]]
**What:** ...
**Why:** ...
**Watch out:**
- ...
[[LEDGER-SPLIT ${key} END function=fn_1]]
What says what the function does as it is, and Why the reason it exists. Write them for somebody who never saw an earlier version, so without "now", "new" or "no longer". Watch out names what would break and how. The first sentence of What says it all by itself, in at most 20 words, because it is also shown alone in lists. Why is one or two sentences. Under Watch out, each warning is a list item of its own, one short sentence. Under "## How it works", write short paragraphs with a blank line between them, or a numbered list if things happen in an order. Put the full name of every function you mention in backquotes. Leave out what you could not run or see.
type is one of feature, fix, data, screen, connection, helper. Tags are lowercase words that somebody would search with to find this function, and that its name doesn't say${p.tags.length ? `. These exist; use one only if it means exactly this, else make your own: ${p.tags.join(", ")}` : ""}.
Functions that need an entry:
${p.functions.map((f) => `- ${f.mark} = ${f.name} in ${f.file}${f.usedBy ? ` | used by: ${f.usedBy}` : ""}`).join("\n") || "- none"}

Under "## Tried and rejected", write only the word None, unless a comment in the code tells of an attempt that was given up. Such an attempt goes between these, naming every function it concerns, and nothing else stands there. If there were none, write only the word None.
[[LEDGER-SPLIT ${key} TRIED function=fn_1,fn_2]]
**Tried:** ...
**Why rejected:** ...
[[LEDGER-SPLIT ${key} END function=fn_1,fn_2]]
${back}`;
  }

  // ---- moving on ----

  async function run(id: number, stop: AbortSignal) {
    let last = "";
    let nudges = 0;
    for (;;) {
      const job = await find(id);
      if (stop.aborted) return;
      if (!moves(job.stage)) {
        const unread = approveUnread && job.stage === "document ready";
        if (unread) {
          await records.decideDocument(job.document_id!, { approved: true, by: "CodeLedger", note: "Approved automatically, unread" });
          await end(id, "done", "");
        }
        try { if (waits(job) && (await next(job))) return; } catch (error) {
          // This file is done, so there is nothing to pause. Somebody has to hear of it.
          console.log(`[job ${id}] the next file couldn't be started: ${message(error)}`);
          return tell(job, `Writing notes stopped early: ${message(error)}`.slice(0, 300));
        }
        if (job.stage !== "paused") tell(job, unread || job.stage === "done" ? "Finished." : job.stage === "stopped" ? job.note : `Your turn: ${job.stage}.`);
        return;
      }
      if (last === job.stage && ++nudges > NUDGES) {
        // With the model on this PC nobody has to decide anything, and a paused one would keep the whole project waiting.
        if (!job.more && job.model !== LOCAL) return pause(id, `${GAVE_UP} ${TOOL}`);
        // One file that doesn't work out must not cost the rest of the night.
        await end(id, "stopped", "No usable document after three attempts. Went on with the next file.");
        if (!(await next(job))) tell(job, "Finished, but the last file didn't work out.");
        return;
      }
      if (last !== job.stage) nudges = 0;
      const text = last === job.stage ? `This step isn't finished: call ${TOOL}. If something keeps you from it, say so in that form.` : await prompt(job);
      last = job.stage;
      const again = text.startsWith("This step isn't finished");
      const done = await turn(job, text, again, stop);
      await records.updateJob(id, { agent_id: done.agentId });
      await records.addTokens(job.run_id, done.tokensIn, done.tokensOut);
      // A plan limit or a lost connection is not a failed try.
      if (done.error && !stop.aborted && (await find(id)).stage === last) return pause(id, done.error, done.error.startsWith(AWAY)); // that one goes on by itself
    }
  }
  async function pause(id: number, why: string, silent = false) {
    const job = await find(id);
    if (ENDED.includes(job.stage) || job.stage === "paused") return;
    await records.updateJob(id, { stage: "paused", paused_stage: job.stage, note: why });
    await records.setRunStatus(job.run_id, "paused");
    if (!silent) tell(job, `Paused: ${why}`);
  }
  /** The next file of a row of them. False when there is none. */
  async function next(job: JobRow) {
    if (!job.more) return false;
    await refresh(job.folder, job.project); // it may have been edited in the meantime
    try {
      drive(await explaining({ projectId: job.project_id, model: job.model, path: job.path ?? "", folder: job.folder, more: job.more - 1, batch: job.batch, full: job.full_pass }));
      return true;
    } catch (error) {
      if (/^Everything in/.test(message(error))) return false;
      throw error;
    }
  }
  async function explaining(j: Parameters<Records["createExplaining"]>[0]) {
    const id = await records.createExplaining({ ...j, most: j.model === LOCAL ? most?.() : undefined });
    await records.updateJob(id, { split_key: (await records.prepareDocument((await find(id)).output_id!)).splitKey });
    return id;
  }
  function drive(id: number) {
    const old = driving.get(id);
    if (old && !old.stop.signal.aborted) return;
    const stop = new AbortController();
    const done = (old?.done ?? Promise.resolve()).then(() => run(id, stop.signal))
      .catch((error) => (stop.signal.aborted ? undefined : pause(id, message(error))))
      .catch((error) => console.error(`[job ${id}]`, error))
      .finally(() => { if (driving.get(id)?.stop === stop) driving.delete(id); });
    driving.set(id, { stop, done });
  }

  return {
    list: () => records.jobs(),
    /** Resolves when nothing is moving any more: it is somebody's turn, or the job ended. */
    settled: (id: number) => driving.get(id)?.done ?? Promise.resolve(),

    /** Documents code that is there already: one file of this folder at a time, or a part of it. */
    async explain(j: { folder: string; name: string; path: string; model: string; files?: number; /** Again, with what is known by now. */ full?: boolean; /** The last full pass, where it stopped, and once more what failed in it. */ goOn?: boolean }) {
      // It covers all that a row of notes would still write, so it takes that one's place. What is written stays.
      if (j.full) for (const o of await records.jobs()) if (o.folder === j.folder && o.kind === "explain" && !ENDED.includes(o.stage) && !waits(o)) {
        check(!o.full_pass || rests(o), "All notes of this project are being redone already. You find it under Notes.");
        await this.stop(o.id);
        await this.settled(o.id);
      }
      const projectId = await refresh(j.folder, j.name);
      await this.clearResting(projectId);
      const batch = j.goOn ? (await records.jobs()).find((o) => o.project_id === projectId && o.full_pass)?.batch : null;
      if (batch) await records.tryAgain(batch);
      const id = await explaining({ projectId, model: j.model, path: j.path, folder: j.folder, more: (j.files ?? 1) - 1, full: j.full, batch });
      drive(id);
      return id;
    },

    async decideDocument(id: number, d: { approved: boolean; by: string; note?: string }) {
      const job = await at(id, "document ready");
      check(d.approved || !(await records.jobs()).some((o) => o.id !== id && o.project_id === job.project_id && !ENDED.includes(o.stage) && !waits(o)), "Another job is working in this project. Send this back when that one is finished.");
      await records.decideDocument(job.document_id!, d);
      if (d.approved) return end(id, "done", "");
      await records.updateJob(id, { stage: "documenting", note: d.note! });
      drive(id);
    },
    async resume(id: number) {
      const job = await at(id, "paused");
      await records.setRunStatus(job.run_id, "running");
      await records.updateJob(id, { stage: job.paused_stage!, paused_stage: null, note: "" });
      drive(id);
    },
    /** Stops at once. The file it was at is begun again when it goes on. */
    async pause(id: number) {
      let job = await find(id);
      check(moves(job.stage), `Not possible now: the job is at "${job.stage}"`);
      for (;;) {
        const moving = driving.get(job.id);
        moving?.stop.abort();
        if (moving && job.agent_id) await cancel(job.agent_id).catch(() => {});
        await Promise.race([moving?.done, new Promise((r) => setTimeout(r, 15_000).unref())]);
        // It may have gone on to the next file just then.
        const next = job.batch && (await records.jobs()).find((o) => o.batch === job.batch && o.id > job.id && !ENDED.includes(o.stage) && !waits(o));
        if (!next) break;
        job = next;
      }
      await pause(job.id, BY_YOU, true);
    },
    /** Notes that rest make way for a new job. Nothing is lost: what is missing is still known. */
    async clearResting(projectId: number) {
      for (const o of await records.jobs()) if (o.project_id === projectId && rests(o)) await this.stop(o.id);
    },
    /** Notes that a restart or a silent server cut short, that a model on this PC can go on with by itself. */
    async interrupted() { return (await records.jobs()).filter((j) => rests(j) && j.model === LOCAL && (j.note === RESTARTED || j.note.startsWith(AWAY))); },
    /** The last full pass of a project, if it was left unfinished or something in it failed. */
    async unfinished(projectId: number) {
      const mine = (await records.jobs()).filter((j) => j.project_id === projectId && j.full_pass), last = mine[0];
      if (!last?.batch || mine.some((j) => j.batch === last.batch && !ENDED.includes(j.stage) && !waits(j))) return null;
      const p = await records.progress(last);
      return p.complete && !p.failed ? null : p;
    },
    async stop(id: number) {
      const job = await find(id);
      check(!ENDED.includes(job.stage), "This job has already ended");
      const moving = driving.get(id);
      moving?.stop.abort();
      await end(id, "stopped", `${CUT_SHORT}. The code stays as it is now.`);
      if (moving && job.agent_id) await cancel(job.agent_id).catch(() => {});
    },
    /** After a restart nothing is moving, whatever the records say. */
    async recover() {
      for (const job of await records.jobs()) if (job.kind === "build" && !ENDED.includes(job.stage)) await end(job.id, "stopped", "CodeLedger no longer runs coding jobs. The code stays as it is now.");
      else if (rests(job) && job.model === LOCAL && job.note.startsWith(GAVE_UP)) await end(job.id, "stopped", "No usable document after three attempts."); // an older version paused these
      else if (moves(job.stage)) await pause(job.id, RESTARTED, job.model === LOCAL);
    },
    /** Before the plugin closes: stop writing, change no records. */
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

    // ---- what the writer hands in. What this throws is what it reads. ----
    forms: {
      async document(id: number, markdown: string) {
        const job = await at(id, "documenting");
        const documentId = await records.submitDocument({ outputId: job.output_id!, markdown, splitKey: job.split_key! });
        await records.updateJob(id, { stage: "document ready", document_id: documentId, note: "" });
        return "Handed in. Stop here.";
      },
    },
  };
}
export type Jobs = ReturnType<typeof createJobs>;
