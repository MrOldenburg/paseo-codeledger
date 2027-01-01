import type { Db } from "./db";

/** Files with functions that need a note, and how many of those had one before they changed; these files go first. Nothing for a project without any notes: the first ones are written when a person asks for them. */
export const outdated = async (db: Db, projectId: number) =>
  db.tx(async (q) => (await q(
    `SELECT file, count(*)::INTEGER AS n, count(*) FILTER (had)::INTEGER AS changed FROM (SELECT f.file_path AS file,
         EXISTS (SELECT 1 FROM doc_entries e JOIN function_versions o ON o.id = e.function_version_id WHERE o.function_id = f.id) AS had FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL
     WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM doc_entries e WHERE e.function_version_id = v.id)
       AND EXISTS (SELECT 1 FROM documents WHERE project_id = $1))
     GROUP BY 1 ORDER BY changed DESC, 1`, [projectId])).map((r) => ({ file: r.file as string, n: r.n as number, changed: r.changed as number })));

/** Has the model on this PC write what is missing, file after file, for as long as nothing stands in its way. */
export function createNotes(d: {
  /** The person's switch. */
  on(): boolean;
  outdated(projectId: number): Promise<{ file: string }[]>;
  /** What it has to wait for, in words, or null. */
  busy(projectId: number): Promise<string | null>;
  /** Documents a part of this file. False when that didn't work out. */
  write(projectId: number, file: string): Promise<boolean>;
}) {
  const failed = new Set<string>(), left = new Set<number>();
  let writing: { project: number; file: string } | null = null;
  let closed = false, queue: Promise<unknown> = Promise.resolve();
  const open = async (projectId: number) => (await d.outdated(projectId)).filter((f) => !failed.has(`${projectId}/${f.file}`));
  const queued = new Set<number>(); // waiting for their turn, or at it
  function start(projectId: number) {
    if (closed || !d.on() || left.has(projectId) || queued.has(projectId)) return;
    queued.add(projectId);
    queue = queue.then(() => go(projectId)).catch((e: unknown) => { console.log(`[notes] ${e instanceof Error ? e.message : e}`); return false; }).then((more) => {
      queued.delete(projectId);
      if (more) start(projectId); // behind the other projects, so that a big one doesn't hold them up
    });
  }
  /** One file. True when there may be another. */
  async function go(projectId: number) {
    if (closed || !d.on()) return false;
    const file = (await open(projectId))[0]?.file;
    if (!file) return false;
    if ((await d.busy(projectId)) || left.has(projectId)) return false; // the next look tries again
    writing = { project: projectId, file };
    try { if (!(await d.write(projectId, file))) failed.add(`${projectId}/${file}`); } finally { writing = null; }
    return true;
  }
  return {
    /** To be called again and again: it goes on with whatever is missing. */
    look: start,
    /** The file whose notes are being written right now. */
    writing: (projectId: number) => (writing?.project === projectId ? writing.file : null),
    /** Why nothing is written at this moment, though notes are missing. */
    async waits(projectId: number) {
      if (!d.on() || writing?.project === projectId || !(await d.outdated(projectId)).length) return null;
      if (!(await open(projectId)).length) return "It tried these, but no usable note came out. Write missing notes tries them again.";
      return (await d.busy(projectId)) ?? "It goes on with these by itself.";
    },
    /** It changed again, so it's worth another try. */
    changed: (projectId: number, files: string[]) => { for (const f of files) failed.delete(`${projectId}/${f}`); start(projectId); },
    /** Leaves a project alone, or takes it up again. */
    leave(projectId: number, alone: boolean) { if (alone) left.add(projectId); else left.delete(projectId); },
    close() { closed = true; },
  };
}
