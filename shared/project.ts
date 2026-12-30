import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const scanState = z.object({
  running: z.boolean(),
  /** The database file and its size. */
  storage: z.string(),
  folder: z.string(),
  error: z.string().nullable(),
  /** Paseo's projects that aren't in here yet. */
  offered: z.array(z.object({ name: z.string(), folder: z.string() })),
  /** The last finished scan since the plugin started. */
  last: z
    .object({ name: z.string(), languages: z.string(), notes: z.array(z.string()), seconds: z.number(), functions: z.number(), links: z.number(), changed: z.number(), unused: z.number() })
    .nullable(),
});
export type ScanState = z.infer<typeof scanState>;

// No `permissions`: both default to Owner-only.
export const startScan = defineRpc({ name: "scan.start", input: z.object({ folder: z.string().trim().min(1) }), output: scanState });
export const readScan = defineRpc({ name: "scan.read", input: z.object({}), output: scanState });
/** The project of the workspace somebody opened CodeLedger in. A git project is added at once, a plain folder after a yes. A folder that holds projects is never added itself: `within` lists them. */
export const addHere = defineRpc({ name: "project.here", input: z.object({ workspaceId: z.string(), yes: z.boolean() }), output: z.object({ folder: z.string(), adding: z.boolean(), error: z.string().nullable(), within: z.array(z.object({ name: z.string(), folder: z.string(), /** Null until it is added. */ id: z.number().nullable(), adding: z.boolean(), error: z.string().nullable() })) }) });
/** The scanned project a folder is in, or null. */
export const projectAt = defineRpc({ name: "project.at", input: z.object({ cwd: z.string() }), output: z.object({ name: z.string().nullable() }) });
/** Projects where so many functions changed at once that their notes wait for a yes. */
export const waitingNotes = defineRpc({ name: "notes.waiting", input: z.object({}), output: z.array(z.object({ project: z.number(), functions: z.number() })) });
export const allowNotes = defineRpc({ name: "notes.allow", input: z.object({ project: z.number() }), output: z.object({}) });
/** Forgets a project and its notes. The code stays. */
export const removeProject = defineRpc({ name: "project.remove", input: z.object({ project: z.number() }), output: z.object({}) });
/** The start page of a project. */
export const readHome = defineRpc({
  name: "project.home", input: z.object({ project: z.number() }),
  output: z.object({
    told: z.number(), /** Without a note. */ missing: z.number(), /** Of these: changed since their note. */ outdated: z.number(),
    /** The file whose notes are being written. */ writing: z.string().nullable(), /** So many functions wait for a yes. */ waiting: z.number(), /** The job that wrote how the project fits together. */ overview: z.number().nullable(),
    recent: z.array(z.object({ id: z.number(), name: z.string(), file: z.string(), says: z.string(), at: z.number(), isNew: z.boolean() })),
  }),
});
