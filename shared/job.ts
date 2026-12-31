import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"] as const;
/** "local" is the engine on this PC. */
const model = z.enum([...MODELS, "local"]);

export const jobView = z.object({
  id: z.number(),
  project: z.string(),
  task: z.string(),
  /** Builds something, or only explains code that is there. */
  kind: z.enum(["build", "explain"]),
  model: z.string(),
  stage: z.string(),
  /** Part of a full pass. */
  full: z.boolean(),
  /** Files that follow this one by themselves. */
  more: z.number(),
  note: z.string(),
  agentId: z.string().nullable(),
  scope: z
    .object({
      version: z.number(), goal: z.string(), outOfScope: z.string(), status: z.string(),
      items: z.array(z.object({ key: z.string(), description: z.string(), howChecked: z.string(), passCondition: z.string() })),
    })
    .nullable(),
  tests: z.array(z.object({ item: z.string(), name: z.string(), command: z.string(), source: z.array(z.string()) })),
  /** Commands that wait for approval, with the scope or by themselves. */
  commands: z.array(z.string()),
  tryNumber: z.number(),
  results: z.array(z.object({ key: z.string(), result: z.string(), error: z.string().nullable(), checkedBy: z.string() })),
  /** The document in pieces: text, and one block for each function. */
  page: z.array(z.object({ text: z.string(), functionId: z.number().nullable(), name: z.string(), mentions: z.array(z.object({ id: z.number(), name: z.string() })) })).nullable(),
  /** Where the document and its functions open side by side. */
  workspaceId: z.string().nullable(),
});
export type JobView = z.infer<typeof jobView>;
const ok = z.object({});

// No `permissions`: all default to Owner-only.
/** The newest job in full, or the one asked for. */
export const readJob = defineRpc({ name: "job.read", input: z.object({ id: z.number().optional(), /** The newest of this one. */ project: z.number().optional() }), output: z.object({ job: jobView.nullable(), /** Documents to be read, oldest first. */ waiting: z.array(z.object({ id: z.number(), title: z.string(), project: z.string() })) }) });
/** What the model on this PC is writing right now: the end of it. Null between two files. */
export const readWriting = defineRpc({ name: "job.writing", input: z.object({}), output: z.object({ job: z.number(), step: z.enum(["reading", "writing", "checking", "correcting"]), text: z.string() }).nullable() });
export const startJob = defineRpc({ name: "job.start", input: z.object({ folder: z.string().trim().min(1), task: z.string().trim().min(1), model }), output: z.object({ id: z.number() }) });
/** Documents existing code. The path is a folder or file in the project; empty is all of it. */
export const explainCode = defineRpc({ name: "job.explain", input: z.object({ folder: z.string().trim().min(1), path: z.string(), model, files: z.number().int().min(1).max(1000), /** Also what has a note, and at the end how it all fits together. Goes on until it is done, whatever the number of files. */ full: z.boolean().optional() }), output: z.object({ id: z.number() }) });
export const decideJob = defineRpc({
  name: "job.decide",
  input: z.object({ id: z.number(), what: z.enum(["scope", "commands", "document", "item", "all documents"]), item: z.string().optional(), approved: z.boolean(), note: z.string().optional() }),
  output: ok,
});
export const moveJob = defineRpc({ name: "job.move", input: z.object({ id: z.number(), to: z.enum(["resume", "stop"]) }), output: ok });

const link = z.object({ id: z.number(), name: z.string() });
export const functionView = z.object({
  /** The project's open workspace, if it has one. */
  workspaceId: z.string().nullable(),
  id: z.number(), name: z.string(), file: z.string(), version: z.number(), code: z.string(), docStatus: z.string(), explanation: z.string().nullable(),
  projectId: z.number(), /** Where it is described as part of the whole. */ document: z.object({ job: z.number(), title: z.string() }).nullable(),
  uses: z.array(link), usedBy: z.array(link), triedBefore: z.array(z.string()),
  lineage: z.array(z.object({
    version: z.number(), at: z.string(), job: z.number().nullable(), /** What the job was about. */ title: z.string().nullable(), why: z.string().nullable(), /** Compared with the version before. */ changes: z.string().nullable(),
    scope: z.string().nullable(), build: z.string().nullable(), proof: z.array(z.object({ run: z.number(), name: z.string(), result: z.string() })), document: z.string().nullable(),
  })),
});
export type FunctionView = z.infer<typeof functionView>;
export const readFunction = defineRpc({ name: "function.read", input: z.object({ id: z.number() }), output: functionView });
const node = link.extend({ file: z.string(), says: z.string() });
/** Everything a change to a function can reach. */
export const readReach = defineRpc({ name: "function.reach", input: z.object({ id: z.number() }), output: z.array(node.extend({ step: z.number(), test: z.boolean() })) });
/** How one function leads to another. Null: no chain of calls joins them. */
export const readPath = defineRpc({ name: "function.path", input: z.object({ from: z.number(), to: z.number() }), output: z.object({ back: z.boolean(), chain: z.array(node.extend({ call: z.string() })) }).nullable() });
/** In the project the workspace lies in, or in all of them. */
export const findFunctions = defineRpc({
  name: "function.find",
  input: z.object({ text: z.string().trim().min(2), workspaceId: z.string().optional(), project: z.number().optional() }),
  output: z.object({
    functions: z.array(link.extend({ file: z.string(), project: z.string(), /** The line of its documentation that matched. */ why: z.string().nullable() })),
    documents: z.array(z.object({ id: z.number(), job: z.number(), title: z.string(), project: z.string() })),
  }),
});

const step = z.object({ id: z.number(), title: z.string(), result: z.string(), detail: z.string().nullable() });
export const listThreads = defineRpc({
  name: "thread.list", input: z.object({}),
  output: z.array(z.object({ id: z.number(), project: z.string(), title: z.string(), task: z.string(), stage: z.string(), model: z.string(), kind: z.string(), at: z.number(), tokensIn: z.number(), tokensOut: z.number() })),
});
export const readThread = defineRpc({
  name: "thread.read", input: z.object({ job: z.number() }),
  output: z.object({
    scopes: z.array(step), before: z.array(step), /** Rounds of tests that proved nothing. */ sentBack: z.array(step), subagents: z.array(step), documents: z.array(step),
    builds: z.array(z.object({ id: z.number(), title: z.string(), detail: z.string(), runs: z.array(step), old: z.array(step), functions: z.array(link) })),
    workspaceId: z.string().nullable(), agentId: z.string().nullable(),
  }),
});
export type Step = z.infer<typeof step>;
/** Projects, or the files of one, or the functions in a file. */
export const browseCode = defineRpc({
  name: "code.browse", input: z.object({ project: z.number().optional(), file: z.string().optional() }),
  output: z.array(z.object({ id: z.number(), name: z.string(), detail: z.string(), folder: z.string().optional(), /** How many functions, and how many have a note. */ n: z.number().optional(), told: z.number().optional(), /** Without a note. */ missing: z.number().optional(), at: z.number().optional() })),
});
export const listDocuments = defineRpc({
  name: "document.list", input: z.object({}),
  output: z.array(z.object({ job: z.number(), project: z.number(), title: z.string(), approved: z.boolean(), at: z.number(), files: z.array(z.string()) })),
});

const asked = z.object({ id: z.number(), question: z.string(), answer: z.string(), state: z.enum(["starting", "reading", "looking", "answering", "done", "failed"]), looked: z.array(z.string()), seconds: z.number() });
export type Asked = z.infer<typeof asked>;
export const askLocal = defineRpc({ name: "ask.start", input: z.object({ project: z.number(), question: z.string().trim().min(3).max(4000) }), output: z.object({}) });
export const readAsked = defineRpc({ name: "ask.read", input: z.object({ project: z.number() }), output: z.object({ notes: z.number(), /** The notes come in books; so many has the engine read since it began. */ books: z.number(), ready: z.number(), asked: z.array(asked) }) });
export const clearAsked = defineRpc({ name: "ask.clear", input: z.object({ project: z.number() }), output: z.object({}) });

const liveStep = z.object({
  id: z.string(), did: z.enum(["looked up", "read", "searched for", "changed", "ran", "handed in"]), what: z.string(), state: z.string(),
  /** Its path in the project. */ file: z.string().nullable(), diff: z.string().nullable(), functions: z.array(link.extend({ says: z.string() })),
});
export type LiveStep = z.infer<typeof liveStep>;
/** What the agent in this workspace that was busy last is doing. */
export const readLive = defineRpc({
  name: "live.read", input: z.object({ workspaceId: z.string() }),
  output: z.object({ agent: z.object({ id: z.string(), title: z.string(), working: z.boolean() }).nullable(), project: z.number().nullable(), steps: z.array(liveStep) }),
});
