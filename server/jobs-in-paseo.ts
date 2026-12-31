import { readFile, realpath } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { JobView } from "../shared/job";
import { type LocalModel, modelSettings } from "../shared/model";
import { createAnswers, isTest } from "./answers";
import { createAsk } from "./ask";
import type { Db } from "./db";
import { createJobs, ENDED, type Jobs, type Plan, toApprove } from "./job";
import { createLocal, LOCAL } from "./local";
import { APP } from "../shared/names";
import { liveSteps } from "./live";
import { callIn, sourceIn } from "./lookup";
import { DATA_DIR } from "./duckdb";
import { createNotes, outdated } from "./notes";
import { checkPlan } from "./plan";
import { worksIn } from "./project";
import { createRecords, waits } from "./records";
import { scanCode } from "./scan";

const LABEL = "codeledger/job";
const by = userInfo().username;
const UNREAD = process.env.CODELEDGER_APPROVAL !== "person";

/** Gives the job driver real agents, and the agents their forms. */
export async function createJobsInPaseo(server: PluginServerContext, db: Db) {
  const stored = server.registerSettings(modelSettings);
  const first = await stored.read();
  let set: LocalModel = first.status === "ready" ? first.values : modelSettings.schema.parse({});
  const records = createRecords(db);
  const answers = createAnswers(db);
  const local = createLocal(() => set);
  /** Why a file was last changed. Gone after a restart: then the note says what the code shows. */
  const reasons = new Map<string, string>();
  /** Notes renewed in the background tell nobody. */
  const silent = new Set<string>();
  const jobs: Jobs = createJobs({
    records, approveUnread: UNREAD,
    scan: scanCode,
    async turn(job, message, again, stop) {
      if (job.model === LOCAL && job.kind === "explain")
        return local.turn(job.id, again, async () => {
          const p = await records.prepareDocument(job.output_id!), ids = p.functions.map((f) => Number(f.mark.slice(3)));
          if (job.full_pass && !ids.length) return { task: job.task, key: job.split_key!, note: job.note, overview: true, functions: [], code: await answers.whole(job.project_id) };
          const known = job.full_pass ? { notes: await answers.notesOn(ids), around: (await answers.near(job.project_id, ids)).filter((f) => f.says) } : undefined;
          return { task: job.task, key: job.split_key!, note: job.note, known, reason: reasons.get(`${job.project_id}/${job.path}`), before: await records.whyBefore(job.output_id!), functions: p.functions, code: await records.codeToExplain(job.output_id!) };
        }, (markdown) => jobs.forms.document(job.id, markdown), stop);
      if (job.model === LOCAL) await local.start(stop);
      else await checkPlan(); // each time: a key set meanwhile would bill per token
      let agent;
      if (job.agent_id) {
        agent = server.paseo.agents.ref(job.agent_id);
        await agent.refresh();
        await agent.send(message);
      } else {
        agent = await server.paseo.agents.create({
          cwd: job.folder,
          title: `Job ${job.id}: ${job.task.slice(0, 60)}`,
          labels: { [LABEL]: String(job.id) },
          config: {
            provider: job.model === LOCAL ? set.agent : `claude/${job.model}`,
            modeId: job.kind === "explain" ? "default" : "acceptEdits",
            // Commands are refused, not asked about: the platform runs the tests, and nobody may be there to answer.
            toolPolicy: {
              preapproved: [...[...(job.kind === "explain" ? ["ledger_submit_document"] : FORMS), "ledger_code"].map((tool) => ({ kind: "mcp" as const, server: "paseo", tool })), ...(job.kind === "explain" ? ["Read", "Grep", "Glob"] : ["Agent", "Task"]).map((name) => ({ kind: "tool" as const, name }))],
              unmatched: "deny",
              denyMessage: job.kind === "explain" ? "Not allowed: this job only reads. Read files inside the project, ask ledger_code, and hand in ledger_submit_document." : "Not allowed in a CodeLedger job. Read and edit files inside the project, use ledger_compile to compile, and leave running tests to the platform.",
            },
          },
          prompt: message,
        });
        await records.updateJob(job.id, { agent_id: agent.id }); // now, so that it can be stopped and found again
      }
      let done = await agent.waitForFinish(10 * 60_000);
      while (done.status === "timeout" || done.status === "permission") {
        if (done.status === "permission") await new Promise((r) => setTimeout(r, 2000));
        done = await agent.waitForFinish(10 * 60_000);
      }
      if (job.model === LOCAL) local.release();
      return { agentId: agent.id, error: done.error, tokensIn: (agent.lastUsage?.inputTokens ?? 0) + (agent.lastUsage?.cachedInputTokens ?? 0), tokensOut: agent.lastUsage?.outputTokens ?? 0 };
    },
    swaps: path.join(DATA_DIR, "swaps"),
    subagents: async (agentId) => (await server.paseo.agents.ref(agentId).providerSubagents.list({ includeArchived: true })).subagents.map((s) => ({ id: s.id, task: s.description || s.title || "" })),
    cancel: (agentId) => server.paseo.agents.ref(agentId).cancel(),
    tell(job, text) {
      console.log(`[job ${job.id}] ${text}`);
      if (job.kind === "explain" && silent.has(`${job.project_id}/${job.path}`)) return;
      void server.notifications.send({ title: `${APP}: ${job.project}`, body: text, open: { type: "screen", screenId: "main" } }).catch(() => {});
    },
  });
  await jobs.recover();

  server.addHook("agent.open.before", async ({ request }) => {
    const id = Number(request.labels[LABEL]);
    return id ? { ...request, tools: [...request.tools, ...forms(jobs, id)] } : undefined;
  });

  async function workspaceOf(agentId: string) {
    const agent = server.paseo.agents.ref(agentId);
    await agent.refresh().catch(() => null); // a deleted agent has none
    return agent.workspaceId;
  }
  async function view(id?: number, project?: number): Promise<JobView | null> {
    const all = await jobs.list();
    const job = id ? all.find((j) => j.id === id) : all.find((j) => !project || j.project_id === project);
    if (!job) return null;
    const results = job.output_id ? await records.buildResults(job.output_id) : null;
    return {
      id: job.id, project: job.project, task: job.task, kind: job.kind, model: job.model, stage: job.stage, note: job.note, agentId: job.agent_id, full: !!job.full_pass, more: job.more ?? 0,
      scope: job.scope_id && job.kind === "build" ? await records.scope(job.scope_id) : null,
      tests: job.plan ? (JSON.parse(job.plan) as Plan).tests : [],
      commands: toApprove(job),
      tryNumber: job.kind === "build" ? (results?.tryNumber ?? 0) : 0,
      results: results?.items ?? [],
      page: await jobs.page(job.id),
      workspaceId: job.agent_id ? await workspaceOf(job.agent_id) : null,
    };
  }

  const ask = createAsk({ answers, local, kept: path.join(DATA_DIR, "books.json"), source: async (id) => sourceIn((await records.projects()).find((p) => p.id === id)!.folder) });
  const folderOf = async (id: number) => (await records.projects()).find((p) => p.id === id)!.folder;
  const notes = createNotes({
    on: () => set.auto && !!set.model,
    outdated: (id) => outdated(db, id),
    async busy(id) {
      if ((await jobs.list()).some((j) => !ENDED.includes(j.stage) && !waits(j))) return true;
      const folder = await folderOf(id);
      if (await worksIn(server, folder)) return true;
      // Without this, a build at the same time can bring the PC to a stop.
      if (await local.up()) return false;
      return !set.command || Number(/MemAvailable:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf8").catch(() => ""))?.[1] ?? Infinity) < set.memoryGb * 1024 ** 2;
    },
    ask(id, n) {
      void folderOf(id).then((folder) => server.notifications.send({ title: `${APP}: ${path.basename(folder)}`, body: `${n} functions changed at once. Writing their notes would take ${set.name || "the model"} a while, so it waits for your yes, under Settings in ${APP}.`, open: { type: "screen", screenId: "main", params: { tab: "setup" } } })).catch(() => {});
    },
    async write(id, file) {
      const folder = await folderOf(id);
      silent.add(`${id}/${file}`);
      const job = await jobs.explain({ folder, name: path.basename(folder), path: file, model: LOCAL, files: 1 });
      await jobs.settled(job);
      silent.delete(`${id}/${file}`);
      const now = (await jobs.list()).find((j) => j.id === job)!;
      if (now.stage === "paused") await jobs.stop(job); // or it would block the project
      return now.stage === "done" || waits(now);
    },
  });
  const catchUp = async () => { for (const p of await records.projects()) notes.later(p.id); };
  await catchUp(); // what was left when Paseo stopped
  const unsubscribe = stored.subscribe((s) => { if (s.status === "ready") { set = s.values; void catchUp(); } });
  return {
    waitingNotes: () => (set.auto && set.model ? notes.waiting() : []), allowNotes: notes.allow,
    view, ask, models: local.models, writing: local.writing,
    /** After a turn: remembers why, and has the notes renewed when it's quiet. */
    async turned(projectId: number, agentId: string | null, files: string[]) {
      if (!agentId) for (const f of files) reasons.delete(`${projectId}/${f}`); // nobody said why, and what was said earlier was about something else
      else if (files.length) {
        const page = await server.paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true } as never).catch(() => null);
        const said = (type: string) => (page?.entries.map((e) => e.item as { type: string; text?: string }).filter((i) => i.type === type).at(-1)?.text ?? "").slice(0, 1200);
        const why = `Person: ${said("user_message")}\nAgent: ${said("assistant_message")}`;
        for (const f of files) reasons.set(`${projectId}/${f}`, why);
      }
      notes.changed(projectId, files);
    },
    async home(id: number) {
      const old = (await outdated(db, id)).reduce((n, f) => n + f.n, 0);
      return { ...(await answers.home(id)), outdated: old, writing: notes.writing(id), waiting: set.auto && set.model ? (notes.waiting().find((w) => w.project === id)?.functions ?? 0) : 0 };
    },
    async find({ text, workspaceId, project: only }: { text: string; workspaceId?: string; project?: number }) {
      if (!workspaceId) return answers.search(text, only);
      const dir = (await server.paseo.workspaces.list()).entries.find((w) => w.id === workspaceId)?.workspaceDirectory;
      const real = dir ? await realpath(dir) : "";
      const project = (await records.projects()).filter((p) => real === p.folder || real.startsWith(p.folder + path.sep)).sort((a, b) => b.folder.length - a.folder.length)[0];
      if (!project) throw new Error(`${dir ?? "This workspace"} hasn't been scanned yet`);
      return answers.search(text, project.id);
    },
    async live(workspaceId: string) {
      const { entries } = await server.paseo.workspaces.list();
      const dir = entries.find((w) => w.id === workspaceId)?.workspaceDirectory ?? "";
      const real = await realpath(dir).catch(() => dir);
      const project = (await records.projects()).filter((p) => real === p.folder || real.startsWith(p.folder + path.sep)).sort((a, b) => b.folder.length - a.folder.length)[0];
      const agents = (await server.paseo.agents.list({ filter: { workspaceId } } as never)).entries.map((e) => ("agent" in e ? e.agent : e)).filter((a) => a.workspaceId === workspaceId);
      const agent = agents.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
      if (!agent) return { agent: null, project: project?.id ?? null, steps: [] };
      const page = await server.paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 150 });
      const steps = liveSteps(page.entries.map((e) => e.item) as never, project?.folder ?? real).slice(0, 60);
      if (project) for (const s of steps) if (s.file && s.diff) s.functions = await answers.holding(project.id, s.file, s.diff.split("\n").map((l) => l.slice(2).trim()).filter((l) => l.length > 8)).then((all) => all.map((f) => ({ ...f, says: "" })));
      const says = await answers.brief([...new Set(steps.flatMap((s) => s.functions.map((f) => f.id)))]);
      for (const s of steps) for (const f of s.functions) f.says = says.get(f.id) ?? "";
      return { agent: { id: agent.id, title: agent.title ?? "Agent", working: agent.status === "running" }, project: project?.id ?? null, steps };
    },
    documents: () => answers.documents(),
    threads: () => answers.threads(),
    async thread(id: number) {
      const agentId = (await jobs.list()).find((j) => j.id === id)?.agent_id ?? null;
      return { ...(await answers.thread(id)), agentId, workspaceId: agentId ? await workspaceOf(agentId) : null };
    },
    browse: (project?: number, file?: string) => answers.browse(project, file),
    async card(functionId: number) {
      const card = await answers.card(functionId);
      const folder = (await records.projects()).find((p) => p.id === card.projectId)?.folder;
      const { entries } = await server.paseo.workspaces.list();
      return { ...card, workspaceId: entries.find((w) => w.workspaceDirectory === folder)?.id ?? null };
    },
    async reach(id: number) {
      const { reached } = await answers.reach((await answers.card(id)).projectId, `fn_${id}`);
      return reached.map(({ id, name, file, says, step }) => ({ id, name, file, says, step, test: isTest(file) || /^\w*Tests?\./.test(name) }));
    },
    async path(from: number, to: number) {
      const found = await answers.path((await answers.card(from)).projectId, `fn_${from}`, `fn_${to}`);
      return found && { back: found.back, chain: found.chain.map((n, i) => ({ id: n.id, name: n.name, file: n.file, says: n.says, call: found.chain[i + 1] ? `${n.by.startsWith("web ") ? `${n.by.slice(4)}  ` : ""}${callIn(n.code, found.chain[i + 1]!.name, n.by)[0] ?? ""}` : "" })) };
    },
    async explain(j: { folder: string; path: string; model: string; files: number; full?: boolean }) {
      if (j.full && (j.model !== LOCAL || j.path)) throw new Error("A full pass is for a whole project, with the model on this PC");
      if (j.model !== LOCAL) await checkPlan();
      const folder = await realpath(j.folder);
      return jobs.explain({ ...j, files: j.full ? 1_000_000 : j.files, folder, name: path.basename(folder) });
    },
    async start(j: { folder: string; task: string; model: string }) {
      if (j.model !== LOCAL) await checkPlan();
      else if (!set.agent) throw new Error("The model on this PC can only write notes. To let it change code, name a coding agent for it under Settings.");
      const folder = await realpath(j.folder.replace(/^~(?=\/|$)/, homedir()));
      return jobs.start({ ...j, folder, name: path.basename(folder) });
    },
    async decide(d: { id: number; what: "scope" | "commands" | "document" | "item" | "all documents"; item?: string; approved: boolean; note?: string }) {
      const word = { approved: d.approved, by, note: d.note?.trim() || undefined };
      if (d.what === "all documents") {
        const project = (await jobs.list()).find((j) => j.id === d.id)?.project_id;
        for (const j of (await jobs.list()).reverse()) if (waits(j) && j.project_id === project) await jobs.decideDocument(j.id, word);
      } else if (d.what === "scope") await jobs.decideScope(d.id, word);
      else if (d.what === "commands") await jobs.decideCommands(d.id, word);
      else if (d.what === "document") await jobs.decideDocument(d.id, word);
      else await jobs.checkByHand(d.id, { item: d.item ?? "", passed: d.approved, by, note: word.note });
    },
    move: (id: number, to: "resume" | "stop") => jobs[to](id),
    async waiting() {
      const titles = new Map((await answers.threads()).map((t) => [t.id, t.title]));
      return (await jobs.list()).filter(waits).reverse().map((j) => ({ id: j.id, title: titles.get(j.id) || j.task, project: j.project }));
    },
    async close() { unsubscribe(); notes.close(); ask.close(); await jobs.close(); local.stop(); },
  };
}

const FORMS = ["ledger_submit_scope", "ledger_submit_tests", "ledger_submit_build", "ledger_submit_document", "ledger_compile", "ledger_report_subagent"];

function forms(jobs: Jobs, id: number) {
  const form = <I extends z.ZodType>(name: string, description: string, input: I, use: (input: z.output<I>) => Promise<string>) =>
    defineAgentTool({
      name, description, input,
      async execute(given) {
        try {
          return { text: await use(given) };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : String(error) };
        }
      },
    });
  const f = jobs.forms;
  return [
    form("ledger_submit_scope", "Hands in the scope of this job. A person then approves or rejects it.",
      z.object({
        goal: z.string(), out_of_scope: z.string(),
        items: z.array(z.object({ key: z.string().regex(/^S\d+$/).describe("S1, S2, ..."), description: z.string(), how_checked: z.string(), pass_condition: z.string() })),
        commands: z.array(z.string()).describe("Every command the platform will run to prepare and to test, exactly as in ledger_submit_tests later. The person approves these. Empty if everything is checked by hand."),
      }),
      (i) => f.scope(id, { commands: i.commands, goal: i.goal, outOfScope: i.out_of_scope, items: i.items.map((x) => ({ key: x.key, description: x.description, howChecked: x.how_checked, passCondition: x.pass_condition })) })),
    form("ledger_submit_tests", "Hands in the tests for the approved scope. The platform runs the commands itself, from the project folder.",
      z.object({
        prepare_command: z.string().describe("Runs once before the tests, such as a build. Empty if nothing is needed."),
        tests: z.array(z.object({
          item: z.string(), name: z.string(), command: z.string().describe("Passes when its exit code is 0."),
          source: z.array(z.string()).describe("Files (path in the project) or functions (full name) this test lives in."),
          minutes: z.number().positive().max(60).describe("Still running after this long counts as failed."),
          guard: z.string().optional().describe("Only for a test that passes before the build already: what it keeps from breaking."),
        })),
        by_hand: z.array(z.object({ item: z.string(), why: z.string() })),
      }),
      (i) => f.tests(id, { prepare: i.prepare_command, tests: i.tests, byHand: i.by_hand })),
    form("ledger_report_subagent", "Reports on one subagent you started. Needed for each before a step can end.",
      z.object({
        run: z.number().int().describe("The number the platform gave it. Call with 0 to be told which there are."), type: z.enum(["research", "code", "test", "review"]), summary: z.string().describe("What it did or found."),
        sources: z.string().describe("Files or pages it relied on."), problems: z.string().describe("None, if there were none."), used: z.boolean(), used_reason: z.string().describe("Why you used it, or why not."),
      }),
      ({ used_reason, ...r }) => f.subagent(id, { ...r, usedReason: used_reason })),
    form("ledger_compile", "Checks that the project's code compiles, where its language can be checked, and says what is wrong. Costs no try.", z.object({}), () => f.compile(id)),
    form("ledger_submit_build", "Hands in the finished build. The platform then checks it against the scope.",
      z.object({ what_changed: z.string(), why: z.string(), known_gaps: z.string().describe("None, if there are none.") }),
      (i) => f.build(id, { whatChanged: i.what_changed, why: i.why, knownGaps: i.known_gaps })),
    form("ledger_submit_document", "Hands in the document with its split marks. A person then approves or rejects it.", z.object({ markdown: z.string() }), (i) => f.document(id, i.markdown)),
  ];
}
