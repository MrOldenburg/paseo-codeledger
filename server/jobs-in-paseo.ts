import { realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { JobView } from "../shared/job";
import { type LocalModel, modelSettings } from "../shared/model";
import { createAnswers, isTest } from "./answers";
import type { Db } from "./db";
import { BY_YOU, createJobs, ENDED, type Jobs, moves } from "./job";
import { AWAY, createLocal, LOCAL } from "./local";
import { APP } from "../shared/names";
import { liveSteps } from "./live";
import { callIn } from "./lookup";
import { createNotes, outdated } from "./notes";
import { checkPlan } from "./plan";
import { worksIn } from "./project";
import { createRecords, waits, WHOLE } from "./records";
import { createTrust, scanCode } from "./scan";

const LABEL = "codeledger/job";
const by = userInfo().username;
const UNREAD = process.env.CODELEDGER_APPROVAL !== "person";

/** Lets the model on this PC, or Claude, write the notes. */
export async function createJobsInPaseo(server: PluginServerContext, db: Db) {
  const stored = server.registerSettings(modelSettings);
  const first = await stored.read();
  let set: LocalModel = first.status === "ready" ? first.values : modelSettings.schema.parse({});
  const records = createRecords(db);
  const answers = createAnswers(db);
  const local = createLocal(() => set), trust = createTrust();
  /** Why a file was last changed. Gone after a restart: then the note says what the code shows. */
  const reasons = new Map<string, string>();
  /** Notes renewed in the background tell nobody. */
  const silent = new Set<string>();
  const jobs: Jobs = createJobs({
    records, approveUnread: UNREAD,
    scan: (folder) => scanCode(folder, trust.has(folder)), most: () => set,
    async turn(job, message, again, stop) {
      // It gets text and gives text. It has no tools, so it can't open a file or run a command.
      if (job.model === LOCAL)
        return local.turn(job.id, again, async () => {
          const p = await records.prepareDocument(job.output_id!), ids = p.functions.map((f) => Number(f.mark.slice(3)));
          if (job.full_pass && !ids.length) return { task: job.task, key: job.split_key!, note: job.note, overview: true, functions: [], code: await answers.whole(job.project_id) };
          const known = job.full_pass ? { notes: await answers.notesOn(ids), around: (await answers.near(job.project_id, ids)).filter((f) => f.says) } : undefined;
          return { task: job.task, key: job.split_key!, note: job.note, known, reason: reasons.get(`${job.project_id}/${job.path}`), before: await records.whyBefore(job.output_id!), functions: p.functions, inFile: await records.functionsInFile(job.output_id!), code: await records.codeToExplain(job.output_id!) };
        }, (markdown) => jobs.forms.document(job.id, markdown), stop);
      await checkPlan(); // each time: a key set meanwhile would bill per token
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
            provider: `claude/${job.model}`,
            modeId: "default",
            // It reads. All else is refused, not asked about: nobody may be there to answer.
            toolPolicy: {
              preapproved: [...["ledger_submit_document", "ledger_code"].map((tool) => ({ kind: "mcp" as const, server: "paseo", tool })), ...["Read", "Grep", "Glob"].map((name) => ({ kind: "tool" as const, name }))],
              unmatched: "deny",
              denyMessage: "Not allowed: this job only reads. Read files inside the project, ask ledger_code, and hand in ledger_submit_document.",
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
      return { agentId: agent.id, error: done.error, tokensIn: (agent.lastUsage?.inputTokens ?? 0) + (agent.lastUsage?.cachedInputTokens ?? 0), tokensOut: agent.lastUsage?.outputTokens ?? 0 };
    },
    cancel: (agentId) => server.paseo.agents.ref(agentId).cancel(),
    tell(job, text) {
      console.log(`[job ${job.id}] ${text}`);
      if (silent.has(`${job.project_id}/${job.path}`)) return;
      void server.notifications.send({ title: `${APP}: ${job.project}`, body: text, open: { type: "screen", screenId: "main" } }).catch(() => {});
    },
  });
  await jobs.recover();
  /** Notes that were cut short go on by themselves, as soon as the model can. */
  let closed = false;
  async function goOn() {
    const left = await jobs.interrupted();
    if (left.length && set.model && (await local.up()) && !closed) for (const j of left) {
      const key = `${j.project_id}/${j.path}`, alone = !j.more && j.batch === j.id; // most likely renewed in the background
      if (alone) silent.add(key);
      await jobs.resume(j.id).then(() => void jobs.settled(j.id).then(() => alone && silent.delete(key)), (e: unknown) => console.log(`[job ${j.id}] ${e}`));
    }
  }
  let going = false;
  const again = () => { if (!going) { going = true; void goOn().catch((e: unknown) => console.log(`[jobs] ${e}`)).finally(() => { going = false; }); } };
  again();

  server.addHook("agent.open.before", async ({ request }) => {
    const id = Number(request.labels[LABEL]);
    return id ? { ...request, tools: [...request.tools, submitTool(jobs, id)] } : undefined;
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
    return {
      id: job.id, project: job.project, task: job.task, kind: job.kind, model: job.model, stage: job.stage, note: job.note, agentId: job.agent_id, full: !!job.full_pass, more: job.more ?? 0,
      progress: job.kind === "explain" ? await records.progress(job) : null,
      page: await jobs.page(job.id),
      workspaceId: job.agent_id ? await workspaceOf(job.agent_id) : null,
    };
  }

  const folderOf = async (id: number) => (await records.projects()).find((p) => p.id === id)!.folder;
  const notes = createNotes({
    on: () => set.auto && !!set.model,
    outdated: (id) => outdated(db, id),
    async busy(id) {
      const all = await jobs.list(), other = all.find((j) => moves(j.stage));
      if (other) return `It waits until the notes for ${other.project} are written.`;
      if (all.some((j) => j.project_id === id && !ENDED.includes(j.stage) && !waits(j))) return "It waits, because writing notes is paused here.";
      if (await worksIn(server, await folderOf(id))) return "It waits until the agent that works in this project has finished.";
      return (await local.up()) ? null : "It waits, because the model's server doesn't answer.";
    },
    async write(id, file) {
      const folder = await folderOf(id);
      silent.add(`${id}/${file}`);
      const job = await jobs.explain({ folder, name: path.basename(folder), path: file, model: LOCAL, files: 1 });
      await jobs.settled(job);
      silent.delete(`${id}/${file}`);
      const now = (await jobs.list()).find((j) => j.id === job)!;
      if (now.stage === "paused" && (now.note === BY_YOU || now.note.startsWith(AWAY))) return true; // it goes on when they say so, or when the server is back
      if (now.stage === "paused") await jobs.stop(job);
      return now.stage === "done" || waits(now);
    },
  });
  const catchUp = async () => { for (const p of await records.projects()) notes.look(p.id); };
  await catchUp(); // what was left when Paseo stopped
  const clock = setInterval(() => { again(); void catchUp().catch((e: unknown) => console.log(`[notes] ${e}`)); }, 10_000);
  const unsubscribe = stored.subscribe((s) => { if (s.status === "ready") { set = s.values; void catchUp(); } });
  return {
    view, models: local.models, writing: local.writing,
    /** After a turn: remembers why, and has the notes renewed. */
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
      const old = (await outdated(db, id)).reduce((n, f) => n + f.changed, 0);
      return { ...(await answers.home(id)), unfinished: await jobs.unfinished(id), outdated: old, writing: notes.writing(id), waits: await notes.waits(id) };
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
    async explain(j: { folder: string; path: string; model: string; files: number; full?: boolean; goOn?: boolean }) {
      if (j.goOn && !j.full) throw new Error("Only a full pass can go on");
      if (j.full && (j.model !== LOCAL || j.path)) throw new Error("A full pass is for a whole project, with the model on this PC");
      if (j.model !== LOCAL) await checkPlan();
      const folder = await realpath(j.folder);
      return jobs.explain({ ...j, files: j.full ? 1000 * WHOLE : j.files, folder, name: path.basename(folder) });
    },
    async decide(d: { id: number; what: "document" | "all documents"; approved: boolean; note?: string }) {
      const word = { approved: d.approved, by, note: d.note?.trim() || undefined };
      if (d.what === "all documents") {
        const project = (await jobs.list()).find((j) => j.id === d.id)?.project_id;
        for (const j of (await jobs.list()).reverse()) if (waits(j) && j.project_id === project) await jobs.decideDocument(j.id, word);
      } else await jobs.decideDocument(d.id, word);
    },
    /** Ends what is being written or rests in a project, and begins nothing new there until this is over. */
    async without<T>(projectId: number, work: () => Promise<T>) {
      notes.leave(projectId, true);
      try {
        for (const j of await jobs.list()) if (j.project_id === projectId && !ENDED.includes(j.stage) && !waits(j)) { await jobs.stop(j.id); await jobs.settled(j.id); }
        return await work();
      } finally { notes.leave(projectId, false); }
    },
    move: (id: number, to: "resume" | "pause" | "stop") => jobs[to](id),
    async waiting() {
      const titles = new Map((await answers.threads()).map((t) => [t.id, t.title]));
      return (await jobs.list()).filter(waits).reverse().map((j) => ({ id: j.id, title: titles.get(j.id) || j.task, project: j.project }));
    },
    async close() { closed = true; clearInterval(clock); unsubscribe(); notes.close(); await jobs.close(); },
  };
}

const submitTool = (jobs: Jobs, id: number) =>
  defineAgentTool({
    name: "ledger_submit_document", description: "Hands in the document with its split marks.", input: z.object({ markdown: z.string() }),
    async execute({ markdown }) {
      try {
        return { text: await jobs.forms.document(id, markdown) };
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
