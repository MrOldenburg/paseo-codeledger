import type { Db } from "./db";

const QUIET = 2 * 60_000;
/** More than this at once is a branch switch or the like, and takes the model hours. A person decides. */
const MANY = 50;

/** Files, and how many functions in each, with code that changed after its note was written, or that came after the project's first note. What was never documented before that is written only when a person asks for it. */
export const outdated = async (db: Db, projectId: number) =>
  db.tx(async (q) => (await q(
    `SELECT f.file_path AS file, count(*)::INTEGER AS n FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL
     WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM doc_entries e WHERE e.function_version_id = v.id)
       AND (EXISTS (SELECT 1 FROM doc_entries e JOIN function_versions o ON o.id = e.function_version_id WHERE o.function_id = f.id)
         OR f.created_at > (SELECT min(created_at) FROM documents WHERE project_id = $1))
     GROUP BY 1 ORDER BY 1`, [projectId])).map((r) => ({ file: r.file as string, n: r.n as number })));

/** Has the model on this PC renew the notes once a project has been quiet for a while. */
export function createNotes(d: {
  /** The person's switch. */
  on(): boolean;
  outdated(projectId: number): Promise<{ file: string; n: number }[]>;
  /** Somebody works in it, or there is no room for the model: later. */
  busy(projectId: number): Promise<boolean>;
  /** So much is waiting that a person has to say yes. Told once. */
  ask(projectId: number, functions: number): void;
  /** Documents a part of this file. False when that didn't work out. */
  write(projectId: number, file: string): Promise<boolean>;
}, quiet = QUIET, many = MANY) {
  const timers = new Map<number, NodeJS.Timeout>(), failed = new Set<string>(), waiting = new Map<number, number>(), allowed = new Set<number>();
  let writing: { project: number; file: string } | null = null;
  let closed = false, queue: Promise<unknown> = Promise.resolve();
  function later(projectId: number) {
    if (closed || !d.on()) return;
    clearTimeout(timers.get(projectId));
    timers.set(projectId, setTimeout(() => { timers.delete(projectId); start(projectId); }, quiet));
  }
  const start = (projectId: number) => { queue = queue.then(() => go(projectId)).catch((e: unknown) => console.log(`[notes] ${e instanceof Error ? e.message : e}`)); };
  async function go(projectId: number) {
    while (!closed && d.on() && !timers.has(projectId)) { // a new turn starts the waiting again
      const left = (await d.outdated(projectId)).filter((f) => !failed.has(`${projectId}/${f.file}`)), file = left[0]?.file;
      const n = left.reduce((sum, f) => sum + f.n, 0);
      if (file && n > many && !allowed.has(projectId)) {
        if (!waiting.has(projectId)) d.ask(projectId, n);
        waiting.set(projectId, n);
        return;
      }
      waiting.delete(projectId);
      if (!file) return void allowed.delete(projectId);
      if (await d.busy(projectId)) return later(projectId);
      writing = { project: projectId, file };
      try { if (!(await d.write(projectId, file))) failed.add(`${projectId}/${file}`); } finally { writing = null; }
    }
  }
  return {
    later,
    /** The file whose notes are being written right now. */
    writing: (projectId: number) => (writing?.project === projectId ? writing.file : null),
    /** Functions whose notes wait for a person's yes, by project. */
    waiting: () => [...waiting].map(([project, functions]) => ({ project, functions })),
    /** The yes. It holds until all of it is written. */
    allow(projectId: number) { waiting.delete(projectId); allowed.add(projectId); start(projectId); },
    /** It changed again, so it's worth another try. */
    changed: (projectId: number, files: string[]) => { for (const f of files) failed.delete(`${projectId}/${f}`); later(projectId); },
    close() { closed = true; for (const t of timers.values()) clearTimeout(t); },
  };
}
