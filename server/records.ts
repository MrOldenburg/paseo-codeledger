import { createHash } from "node:crypto";
import type { Db, Query, Row } from "./db.ts";
import { listValue } from "./duckdb.ts";
import { newSplitKey, splitDocument } from "./split.ts";

export type Piece = { name: string; file: string; kind?: "function" | "rest of file"; entryPoint?: boolean; code: string };
export type Link = { caller: { name: string; file: string }; called: { name: string; file: string }; /** What found it: a language's own tool, or "name". */ by?: string };

export type Job = {
  kind: "build" | "explain"; batch: number | null; more: number; path: string | null; /** Explains all of the project again. */ full_pass: boolean;
  id: number; project_id: number; run_id: number; agent_id: string | null; model: string; stage: string; paused_stage: string | null; note: string;
  scope_id: number | null; output_id: number | null; document_id: number | null; split_key: string | null;
};
export type JobRow = Job & { task: string; tokens_in: number; tokens_out: number; folder: string; project: string };

/** Jobs that built something are a thing of the past. What they left is still shown. */
export type SideRun = { kind: "before the build" | "old test"; key: string; name: string; version: number; result: string; error: string | null; guard: string | null };

/** A person ended it, so it didn't fail. */
export const CUT_SHORT = "Stopped by you";
/** So many files in a row stand for all there are. */
export const WHOLE = 1000;
// One document has to stay readable, and one reading affordable.
const MOST_FUNCTIONS = 30;
const MOST_CODE = 60_000;
/** A written document that waits for its reader keeps nobody else from working. */
export const waits = (j: { kind: string; stage: string }) => j.kind === "explain" && j.stage === "document ready";
const BUSY = "stage NOT IN ('done', 'stopped') AND NOT (kind = 'explain' AND stage = 'document ready')";
const fingerprint = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const at = (p: { name: string; file: string }) => `${p.file}\n${p.name}`;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const filled = (fields: Record<string, string>) => {
  for (const [name, value] of Object.entries(fields)) check(value.trim(), `${name} is missing`);
};

async function one(q: Query, table: string, id: number) {
  const [row] = await q(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  check(row, `No row ${id} in ${table}`);
  return row;
}
async function insert(q: Query, table: string, row: Record<string, unknown>): Promise<number> {
  const names = Object.keys(row);
  const [made] = await q(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    Object.values(row),
  );
  return made!.id;
}
/** Many rows at once, ids back in the same order. A whole game is thousands of functions, and one by one that takes minutes. */
async function insertMany(q: Query, table: string, rows: Record<string, unknown>[]): Promise<number[]> {
  const ids: number[] = [];
  for (let from = 0; from < rows.length; from += 500) {
    const part = rows.slice(from, from + 500);
    const names = Object.keys(part[0]!);
    const made = await q("SELECT nextval('ids')::INTEGER AS id FROM range($1::INTEGER)", [part.length]);
    const values = part.map((_, r) => `(${[made[r]!.id, ...names.map((_, c) => `$${r * names.length + c + 1}`)].join(", ")})`);
    await q(`INSERT INTO ${table} (id, ${names.join(", ")}) VALUES ${values.join(", ")}`, part.flatMap((row) => names.map((n) => row[n])));
    ids.push(...made.map((m) => m.id));
  }
  return ids;
}
async function updateMany(q: Query, table: string, change: string, ids: number[]) {
  if (ids.length) await q(`UPDATE ${table} SET ${change} WHERE id IN (SELECT unnest($1::INTEGER[]))`, [listValue(ids)]);
}
const fnIds = (ids: number[]) => ids.map((id) => `fn_${id}`);
const idOf = (mark: string) => Number(mark.replace(/^fn_/, ""));

export function createRecords(db: Db) {
  const { tx } = db;

  return {
    openProject: (p: { name: string; folder: string; language: string }) =>
      tx(async (q) => {
        const [known] = await q("SELECT id FROM projects WHERE folder = $1", [p.folder]);
        const id: number = known?.id ?? (await insert(q, "projects", p));
        await q("UPDATE projects SET last_opened_at = now() WHERE id = $1", [id]);
        return id;
      }),

    /** Oldest opened first. */
    projects: () =>
      tx(async (q) => (await q("SELECT id, folder FROM projects ORDER BY last_opened_at")) as { id: number; folder: string }[]),

    /**
     * Starts a job that only explains code: the file in this folder (or the file itself) that other files use most and that still needs it.
     * What is to be explained stands in output_functions, as for a build. The scope is only there because a build needs one: it is
     * version 0 and never current, so it can't take the place of a real one.
     * A full pass also takes what has a note already, once each. After the last file comes a job without functions: how the project fits together.
     */
    createExplaining: (j: { projectId: number; model: string; path: string; folder: string; more?: number; batch?: number | null; full?: boolean; most?: { functions: number; code: number } }) =>
      tx(async (q) => {
        const [busy] = await q(`SELECT id FROM jobs WHERE project_id = $1 AND ${BUSY}`, [j.projectId]);
        check(!busy, "This project already has an open job. Finish or stop it first.");
        const path = j.path.trim().replace(/^\.?\/+|\/+$/g, "");
        const [any] = await q("SELECT 1 FROM functions WHERE project_id = $1 AND removed_at IS NULL AND ($2 = '' OR file_path = $2 OR starts_with(file_path, $2 || '/')) LIMIT 1", [j.projectId, path]);
        check(any, `This project has no scanned code in ${path}`);
        const open = await q(
          `WITH used AS (SELECT c.file_path, count(DISTINCT v.function_id) AS n FROM function_links l JOIN functions c ON c.id = l.called_function_id
             JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL AND f.file_path <> c.file_path
             WHERE l.project_id = $1 AND l.is_active GROUP BY c.file_path)
           SELECT f.file_path, v.id, length(v.code_text) AS size FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL LEFT JOIN used u ON u.file_path = f.file_path
           WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL AND ($2 = '' OR f.file_path = $2 OR starts_with(f.file_path, $2 || '/'))
             AND ($4 OR NOT EXISTS (SELECT 1 FROM doc_entries e WHERE e.function_version_id = v.id))
             AND NOT EXISTS (SELECT 1 FROM output_functions o JOIN jobs x ON x.output_id = o.output_id
               WHERE o.function_version_id = v.id AND x.kind = 'explain' AND (x.stage NOT IN ('done', 'stopped') OR x.batch = $3))
           ORDER BY coalesce(u.n, 0) DESC, f.file_path, f.id`, [j.projectId, path, j.batch ?? -1, j.full ?? false]);
        const size = (r: Row) => Number(r.size);
        // A full pass goes from the bottom up: a file comes after those it uses, so that their new notes are there. In a circle, the one with the fewest still to come goes first.
        const ahead = new Map<string, number>();
        if (j.full) for (const l of await q(
          `SELECT f.file_path AS file, list(DISTINCT c.file_path)::VARCHAR[] AS uses FROM function_links l JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL
           JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL JOIN functions c ON c.id = l.called_function_id AND c.removed_at IS NULL
           WHERE l.project_id = $1 AND l.is_active AND f.file_path <> c.file_path GROUP BY 1`, [j.projectId])) ahead.set(l.file, (l.uses as string[]).filter((f) => open.some((o) => o.file_path === f)).length);
        const file = [...new Set(open.map((r) => r.file_path as string))].sort((a, b) => (ahead.get(a) ?? 0) - (ahead.get(b) ?? 0))[0]; // the most used one, where that is equal
        const overview = !file && !!j.full;
        check(file || overview, `Everything in ${path || "this project"} is documented or waits for you to read it`);
        const all = open.filter((r) => r.file_path === file);
        const chosen: Row[] = [];
        let code = 0;
        for (const r of all) {
          code += size(r);
          if (chosen.length && (code > (j.most?.code ?? MOST_CODE) || chosen.length >= (j.most?.functions ?? MOST_FUNCTIONS))) break;
          chosen.push(r);
        }
        const now = chosen.length, left = all.length - now;
        const task = overview ? "Explain how the whole project fits together" : `Explain ${file}: ${now} ${now === 1 ? "function" : "functions"}${left ? `, ${left} more in this file are left for a next job` : ""}`;
        const runId = await insert(q, "agent_runs", { project_id: j.projectId, agent: "claude", model: j.model, task });
        const base = { project_id: j.projectId, created_by_run: runId };
        const scopeId = await insert(q, "scopes", { ...base, version: 0, goal: task, out_of_scope: "Changing anything", status: "approved" });
        await q("UPDATE scopes SET replaced_at = now() WHERE id = $1", [scopeId]);
        const outputId = await insert(q, "outputs", {
          ...base, scope_id: scopeId, loop_number: 1, location: j.folder, fingerprint: fingerprint(chosen.map((r) => r.id).join()), what_changed: "Nothing", why: "To explain what is there", known_gaps: "No test ran",
        });
        if (now) await q("INSERT INTO output_functions SELECT $1::INTEGER, unnest($2::INTEGER[])", [outputId, listValue(chosen.map((r) => r.id as number))]);
        const id = await insert(q, "jobs", { project_id: j.projectId, run_id: runId, model: j.model, stage: "documenting", kind: "explain", scope_id: scopeId, output_id: outputId, batch: j.batch, more: overview ? 0 : (j.more ?? 0), path, full_pass: j.full ?? false });
        if (!j.batch) await q("UPDATE jobs SET batch = $1 WHERE id = $1", [id]);
        return id;
      }),
    /** How far a row of notes is. Counted in functions when it goes through all of a path, else in files. Failed: it was tried and no note came out, and none was written since. */
    progress: (j: { project_id: number; batch: number | null; path: string | null; full_pass: boolean }) =>
      tx(async (q) => {
        const [files] = await q(`SELECT count(*)::INTEGER AS n, count(*) FILTER (stage IN ('done', 'document ready'))::INTEGER AS done, count(*) FILTER (stage = 'stopped' AND NOT starts_with(note, '${CUT_SHORT}'))::INTEGER AS failed,
          (SELECT more FROM jobs WHERE batch = $1 ORDER BY id DESC LIMIT 1) AS more, coalesce(max(more), 0) AS most,
          count(*) FILTER (stage = 'done' AND NOT EXISTS (SELECT 1 FROM output_functions o WHERE o.output_id = jobs.output_id))::INTEGER AS overview FROM jobs WHERE batch = $1`, [j.batch]);
        const all = j.full_pass || files!.most >= WHOLE - 1;
        if (!all) return { of: "files" as const, done: files!.done as number, total: (files!.n + files!.more) as number, failed: files!.failed as number, complete: !files!.more };
        const by = (which: string) => `EXISTS (SELECT 1 FROM output_functions o JOIN function_versions w ON w.id = o.function_version_id JOIN jobs x ON x.output_id = o.output_id WHERE w.function_id = f.id AND x.kind = 'explain' AND ${which})`;
        const [n] = await q(
          `SELECT count(*)::INTEGER AS total, count(*) FILTER (done)::INTEGER AS done, count(*) FILTER (failed AND NOT done)::INTEGER AS failed FROM (
             SELECT ${by("x.id >= $2 AND x.stage IN ('done', 'document ready')")} AS done, ${by(`x.batch = $2 AND x.stage = 'stopped' AND NOT starts_with(x.note, '${CUT_SHORT}')`)} AS failed, EXISTS (SELECT 1 FROM doc_entries e WHERE e.function_version_id = v.id) AS told
             FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL
             WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL AND ($3 = '' OR f.file_path = $3 OR starts_with(f.file_path, $3 || '/'))) WHERE $4 OR done OR failed OR NOT told`,
          [j.project_id, j.batch, j.path ?? "", j.full_pass]);
        return { of: "functions" as const, done: n!.done as number, total: n!.total as number, failed: n!.failed as number, complete: files!.overview > 0 };
      }),
    /** What failed in a row, or was cut short, no longer counts as tried in it. */
    tryAgain: (batch: number) => tx(async (q) => { await q("UPDATE jobs SET batch = NULL WHERE batch = $1 AND stage = 'stopped'", [batch]); }),
    /** The code a job explains, for a model that can't look for itself. */
    // Each with its number: with the name alone, the model once wrote every note under the function after it.
    codeToExplain: (outputId: number) =>
      tx(async (q) => (await q(
        `SELECT f.id, f.name, v.code_text AS code FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id JOIN functions f ON f.id = v.function_id WHERE o.output_id = $1 ORDER BY f.id`, [outputId],
      )).map((f) => `// fn_${f.id} ${f.name}\n${f.code}`).join("\n\n")),
    /** How many functions the file of this job has, also those that aren't part of it. */
    functionsInFile: (outputId: number) =>
      tx(async (q) => Number((await q(
        `SELECT count(*) AS n FROM functions f WHERE f.kind = 'function' AND f.removed_at IS NULL AND (f.project_id, f.file_path) IN
           (SELECT (g.project_id, g.file_path) FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id JOIN functions g ON g.id = v.function_id WHERE o.output_id = $1)`, [outputId]))[0]!.n)),
    /** Why these functions exist, as the last approved notes on their older versions had it. */
    whyBefore: (outputId: number) =>
      tx(async (q) => (await q(
        `SELECT v.function_id AS id, trim(regexp_extract(e.explanation, '(?s)\\*\\*Why:\\*\\*(.*?)(\\n\\*\\*|$)', 1)) AS why
         FROM output_functions o JOIN function_versions n ON n.id = o.function_version_id JOIN function_versions v ON v.function_id = n.function_id AND v.id <> n.id
         JOIN doc_entries e ON e.function_version_id = v.id JOIN documents d ON d.id = e.document_id AND d.status = 'approved'
         WHERE o.output_id = $1 QUALIFY row_number() OVER (PARTITION BY v.function_id ORDER BY e.id DESC) = 1`, [outputId],
      )).filter((r) => r.why && !/^Not stated/i.test(r.why as string)).map((r) => ({ mark: `fn_${r.id}`, why: (r.why as string).replace(/\s+/g, " ").slice(0, 500) }))),
    updateJob: (id: number, change: Partial<Omit<Job, "id" | "project_id" | "run_id">>) =>
      tx(async (q) => {
        const names = Object.keys(change);
        await q(`UPDATE jobs SET ${names.map((n, i) => `${n} = $${i + 2}`).join(", ")} WHERE id = $1`, [id, ...Object.values(change)]);
      }),
    /** Everything about a project, for good. DuckDB refuses to delete a row in the same step as what points at it, so each table is a step of its own.
     *  The project itself goes last: when this is cut short, it is still listed and can be removed again. */
    async removeProject(id: number) {
      const own = (table: string) => `(SELECT id FROM ${table} WHERE project_id = $1)`;
      for (const from of [
        `output_functions WHERE output_id IN ${own("outputs")}`, `test_run_functions WHERE test_run_id IN ${own("test_runs")}`,
        `test_parts WHERE test_id IN ${own("tests")}`, `subagents WHERE run_id IN ${own("agent_runs")}`,
        ...["jobs", "rejected_attempts", "doc_entries", "documents", "side_runs", "test_runs", "test_data", "tests", "function_links", "function_versions", "functions", "outputs", "scope_items", "scopes"].map((t) => `${t} WHERE project_id = $1`),
        "agent_runs WHERE project_id = $1 AND parent_run_id IS NOT NULL", "agent_runs WHERE project_id = $1", "projects WHERE id = $1",
      ]) await tx((q) => q(`DELETE FROM ${from}`, [id]));
    },
    /** In milliseconds, a little early rather than late. */
    lastScan: (projectId: number) => tx(async (q) => Number((await q("SELECT epoch_ms(max(last_seen_at)) AS at FROM functions WHERE project_id = $1", [projectId]))[0]?.at ?? 0) - 60_000),
    /** Newest first. */
    jobs: () =>
      tx(async (q) => (await q(
        `SELECT j.*, r.task, r.tokens_in::DOUBLE AS tokens_in, r.tokens_out::DOUBLE AS tokens_out, p.folder, p.name AS project
         FROM jobs j JOIN agent_runs r ON r.id = j.run_id JOIN projects p ON p.id = j.project_id ORDER BY j.id DESC`)) as JobRow[]),
    /** The latest result of every item in one build. */
    buildResults: (outputId: number) =>
      tx(async (q) => {
        const output = await one(q, "outputs", outputId);
        const rows = await q(
          `WITH latest AS (SELECT r.*, t.name AS test_name, t.version AS test_version FROM test_runs r LEFT JOIN tests t ON t.id = r.test_id WHERE r.output_id = $1
             QUALIFY row_number() OVER (PARTITION BY r.scope_item_id, coalesce(t.name, '') ORDER BY r.id DESC) = 1)
           SELECT i.id AS item_id, i.item_key, i.pass_condition, l.id AS run_id, l.result, l.error, l.decided_by, l.test_id, l.test_name, l.test_version
           FROM scope_items i LEFT JOIN latest l ON l.scope_item_id = i.id WHERE i.scope_id = $2 ORDER BY i.id, l.id`,
          [outputId, output.scope_id],
        );
        return { tryNumber: output.loop_number as number, items: rows.map((r) => ({
          itemId: r.item_id as number, key: r.item_key as string, passCondition: r.pass_condition as string, runId: r.run_id as number | null, testId: r.test_id as number | null,
          result: (r.result ?? "not checked") as string, error: r.error as string | null,
          checkedBy: r.decided_by ? String(r.decided_by) : r.test_name ? `${r.test_name} v${r.test_version}` : "",
        })) };
      }),
    /** Tests this job changed after first writing them. */
    changedTests: (runId: number) =>
      tx(async (q) => (await q("SELECT name, count(*)::INTEGER AS versions FROM tests WHERE created_by_run = $1 GROUP BY name HAVING count(*) > 1 ORDER BY name", [runId])) as { name: string; versions: number }[]),
    /** The last run of each kind for every test of a job; old tests only for this build. */
    sideRuns: (runId: number, outputId: number | null) =>
      tx(async (q) => (await q(
        `SELECT s.kind, i.item_key AS key, t.name, t.version, s.result, s.error, s.guard_reason AS guard FROM side_runs s JOIN tests t ON t.id = s.test_id JOIN scope_items i ON i.id = s.scope_item_id
         WHERE s.created_by_run = $1 AND (s.output_id IS NULL OR s.output_id = $2) QUALIFY row_number() OVER (PARTITION BY s.kind, t.name, i.item_key ORDER BY s.id DESC) = 1 ORDER BY s.kind, i.item_key, t.name`,
        [runId, outputId])) as SideRun[]),

    /** What the reader needs beside the text of a document. */
    documentPage: (documentId: number) =>
      tx(async (q) => {
        const doc = await one(q, "documents", documentId);
        const output = await one(q, "outputs", doc.output_id);
        const scope = await one(q, "scopes", output.scope_id);
        const explains = await explaining(q, output);
        const functions = await q(
          `SELECT f.id, f.name, f.file_path, v.version FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id
           JOIN functions f ON f.id = v.function_id WHERE o.output_id = $1 AND ($3 OR v.created_by_run = $2)`,
          [output.id, output.created_by_run, explains],
        );
        // Functions the text names in passing, so that the reader can open those too.
        const said = [...new Set([...(doc.full_text as string).matchAll(/`([\w.]+)(?:\([^`]*\))?`/g)].map((m) => m[1]!))];
        const named = said.length ? await q(
          `SELECT split_part(name, '(', 1) AS name, min(id) AS id FROM functions WHERE project_id = $1 AND kind = 'function' AND removed_at IS NULL AND list_contains($2::VARCHAR[], split_part(name, '(', 1)) GROUP BY ALL HAVING count(*) = 1`,
          [doc.project_id, listValue(said)]) : [];
        return {
          explains,
          model: (await one(q, "agent_runs", output.created_by_run)).model as string | null,
          named: named.map((f) => ({ id: f.id as number, name: f.name as string })),
          text: doc.full_text as string, key: doc.split_key as string, status: doc.status as string, version: doc.version as number, outputId: output.id as number,
          tryNumber: output.loop_number as number, scopeVersion: scope.version as number, scopeBy: `${scope.decided_by}${scope.decision_note ? ` (${scope.decision_note})` : ""}`, runId: output.created_by_run as number,
          functions: functions.map((f) => ({ mark: `fn_${f.id}`, name: f.name as string, file: f.file_path as string, version: f.version as number })),
        };
      }),

    /** Paseo reports tokens for the last turn only, so they are added up here. */
    addTokens: (runId: number, tokensIn: number, tokensOut: number) =>
      tx(async (q) => {
        await one(q, "agent_runs", runId);
        await q("UPDATE agent_runs SET tokens_in = tokens_in + $2, tokens_out = tokens_out + $3 WHERE id = $1", [
          runId, tokensIn, tokensOut,
        ]);
      }),

    setRunStatus: (runId: number, status: "running" | "paused" | "finished" | "stopped") =>
      tx(async (q) => {
        await one(q, "agent_runs", runId);
        const ended = status === "finished" || status === "stopped";
        await q(`UPDATE agent_runs SET status = $2, ended_at = ${ended ? "now()" : "NULL"} WHERE id = $1`, [runId, status]);
      }),

    /** Saves what a code scan found. Leave out runId for edits made outside CodeLedger. */
    recordScan: (s: { projectId: number; runId?: number; pieces: Piece[]; links: Link[]; foundBy?: string; reasons?: Record<string, string> }) =>
      tx(async (q) => {
        check(new Set(s.pieces.map(at)).size === s.pieces.length, "The scan found two pieces with the same file and name");
        const base = { project_id: s.projectId, created_by_run: s.runId };
        const known = new Map(
          (
            await q(
              `SELECT f.*, v.id AS version_id, v.version, v.fingerprint FROM functions f
               JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL WHERE f.project_id = $1`,
              [s.projectId],
            )
          ).map((f) => [at({ name: f.name, file: f.file_path }), f]),
        );
        // Moved to another file or class: the same code and the same last name, gone there and new here. It keeps its number, history and documentation.
        // ponytail: one that is moved and changed between two scans counts as new.
        const lastName = (name: string) => name.split("(")[0]!.split(".").pop();
        const mark = (name: string, print: string) => `${lastName(name)}\n${print}`;
        const here = new Set(s.pieces.map(at));
        const left = Map.groupBy([...known].filter(([key, f]) => !here.has(key) && !f.removed_at), ([, f]) => mark(f.name, f.fingerprint));
        const come = Map.groupBy(s.pieces.filter((p) => !known.has(at(p))), (p) => mark(p.name, fingerprint(p.code)));
        for (const [key, from] of left) {
          const to = come.get(key);
          if (from.length !== 1 || to?.length !== 1) continue; // more than one it could be: don't guess
          const [[old, f], p] = [from[0]!, to[0]!];
          await q("UPDATE functions SET name = $2, file_path = $3 WHERE id = $1", [f.id, p.name, p.file]);
          known.delete(old);
          known.set(at(p), f);
        }
        const now = new Map<string, { functionId: number; versionId: number }>();
        const changed: number[] = [];
        const replaced: number[] = [];
        const fresh = s.pieces.filter((p) => !known.has(at(p)));
        const freshIds = await insertMany(q, "functions", fresh.map((p) => ({
          ...base, name: p.name, file_path: p.file, kind: p.kind ?? "function", is_entry_point: p.entryPoint ?? false,
        })));
        const idOfNew = new Map(fresh.map((p, i) => [at(p), freshIds[i]!]));
        const versions: { key: string; functionId: number; row: Record<string, unknown> }[] = [];
        for (const p of s.pieces) {
          const old = known.get(at(p));
          const print = fingerprint(p.code);
          const functionId: number = old?.id ?? idOfNew.get(at(p))!;
          if (old && old.is_entry_point !== (p.entryPoint ?? false))
            await q("UPDATE functions SET is_entry_point = $2 WHERE id = $1", [functionId, p.entryPoint ?? false]);
          if (old?.fingerprint !== print) {
            if (old) replaced.push(old.version_id);
            versions.push({ key: at(p), functionId, row: {
              ...base, function_id: functionId, version: (old?.version ?? 0) + 1, code_text: p.code, fingerprint: print,
              change_reason: s.reasons?.[p.name],
            } });
            changed.push(functionId);
          } else now.set(at(p), { functionId, versionId: old.version_id });
        }
        const versionIds = await insertMany(q, "function_versions", versions.map((v) => v.row));
        versions.forEach((v, i) => now.set(v.key, { functionId: v.functionId, versionId: versionIds[i]! }));
        // One statement per change, not per row: DuckDB stores columns, so single-row updates are slow and bloat the file.
        const seenIds = [...now.values()].map((n) => n.functionId);
        await updateMany(q, "function_versions", "replaced_at = now()", replaced);
        await updateMany(q, "functions", "last_seen_at = now(), removed_at = NULL", seenIds);
        await updateMany(q, "functions", "removed_at = now()", [...known].filter(([key, f]) => !now.has(key) && !f.removed_at).map(([, f]) => f.id));

        const wanted = new Map<string, [number, number, string]>();
        for (const l of s.links) {
          const caller = now.get(at(l.caller));
          const called = now.get(at(l.called));
          check(caller && called, `A link names something the scan didn't find: ${l.caller.name} -> ${l.called.name}`);
          wanted.set(`${caller.versionId}>${called.functionId}`, [caller.versionId, called.functionId, l.by ?? s.foundBy ?? "name"]);
        }
        const saved = await q(
          `SELECT l.* FROM function_links l JOIN function_versions v ON v.id = l.caller_version_id
           WHERE l.project_id = $1 AND v.replaced_at IS NULL`,
          [s.projectId],
        );
        const [seen, gone]: [number[], number[]] = [[], []];
        for (const l of saved) (wanted.delete(`${l.caller_version_id}>${l.called_function_id}`) ? seen : gone).push(l.id);
        await updateMany(q, "function_links", "last_seen_at = now(), is_active = true", seen);
        await updateMany(q, "function_links", "is_active = false", gone);
        await insertMany(q, "function_links", [...wanted.values()].map(([caller, called, by]) => ({
          ...base, caller_version_id: caller, called_function_id: called, found_by: by,
        })));
        return { changed };
      }),

    /** What the agent is told before it writes the document. */
    prepareDocument: (outputId: number) =>
      tx(async (q) => {
        const output = await one(q, "outputs", outputId);
        const texts = await q(
          `SELECT code_text AS t FROM function_versions WHERE project_id = $1 UNION ALL SELECT full_text FROM documents WHERE project_id = $1
           UNION ALL SELECT goal || out_of_scope FROM scopes WHERE project_id = $1 UNION ALL SELECT code_text FROM tests WHERE project_id = $1`,
          [output.project_id],
        );
        const { required, all } = await functionsInBuild(q, output);
        const list = async (ids: number[]) =>
          (ids.length ? await q(`SELECT id, name, file_path FROM functions WHERE id IN (${ids.join()}) ORDER BY id`) : []).map((f) => ({ mark: `fn_${f.id}`, name: f.name as string, file: f.file_path as string }));
        const explains = await explaining(q, output);
        const users = new Map<number, string>();
        if (explains)
          for (const u of await q(
            `SELECT l.called_function_id AS id, list(DISTINCT f.name ORDER BY f.name)[:4]::VARCHAR AS names, count(DISTINCT f.id)::INTEGER AS n FROM function_links l JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL
             JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL WHERE l.project_id = $1 AND l.is_active AND f.id <> l.called_function_id AND f.kind = 'function' GROUP BY ALL`, [output.project_id]))
            users.set(u.id, `${u.names.slice(1, -1)}${u.n > 4 ? ` and ${u.n - 4} more` : ""}`);
        const tags = await q("SELECT DISTINCT unnest(tags) AS tag FROM doc_entries WHERE project_id = $1 ORDER BY 1", [output.project_id]);
        return {
          splitKey: newSplitKey(texts.map((t) => t.t)),
          functions: (await list(required)).map((f) => ({ ...f, usedBy: explains ? (users.get(idOf(f.mark)) ?? "nothing that the scan sees") : null })),
          tags: tags.map((t) => t.tag as string),
        };
      }),

    submitDocument: (d: { outputId: number; markdown: string; splitKey: string }) =>
      tx(async (q) => {
        const output = await one(q, "outputs", d.outputId);
        await split(q, output, d.markdown, d.splitKey);
        await q("UPDATE documents SET replaced_at = now() WHERE output_id = $1 AND replaced_at IS NULL", [d.outputId]);
        const [last] = await q("SELECT coalesce(max(version), 0)::INTEGER AS v FROM documents WHERE output_id = $1", [d.outputId]);
        return insert(q, "documents", {
          project_id: output.project_id, created_by_run: output.created_by_run, output_id: d.outputId,
          version: last!.v + 1, full_text: d.markdown, split_key: d.splitKey,
        });
      }),

    /** Approving cuts the document and saves its entries in the same step, so there is never one without the other. */
    decideDocument: (documentId: number, d: { approved: boolean; by: string; note?: string }) =>
      tx(async (q) => {
        const doc = await decide(q, documentId, d);
        if (!d.approved) return;
        const output = await one(q, "outputs", doc.output_id);
        const { entries, attempts } = await split(q, output, doc.full_text, doc.split_key);
        const versions = new Map(
          (
            await q(
              `SELECT v.function_id, v.id FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id WHERE o.output_id = $1`,
              [output.id],
            )
          ).map((v) => [v.function_id, v.id]),
        );
        const base = { project_id: output.project_id, created_by_run: output.created_by_run, document_id: documentId };
        for (const e of entries)
          await insert(q, "doc_entries", {
            ...base, function_version_id: versions.get(idOf(e.functionId)), explanation: e.text, entry_type: e.type, tags: listValue(e.tags),
          });
        for (const a of attempts)
          for (const f of a.functionIds) await insert(q, "rejected_attempts", { ...base, function_id: idOf(f), note: a.text });
        // Without this, everything would be in the documents twice after a full pass. One goes when each of its functions has a newer note, an overview when there is a newer one.
        if ((await q("SELECT 1 FROM jobs WHERE run_id = $1 AND full_pass", [output.created_by_run])).length)
          await updateMany(q, "documents", "replaced_at = now()", (await q(
            `WITH e AS (SELECT e.id, e.document_id, max(e.id) OVER (PARTITION BY v.function_id) AS newest FROM doc_entries e JOIN function_versions v ON v.id = e.function_version_id WHERE e.project_id = $1)
             SELECT d.id FROM documents d JOIN jobs j ON j.run_id = d.created_by_run AND j.kind = 'explain' LEFT JOIN e ON e.document_id = d.id
             WHERE d.project_id = $1 AND d.id <> $2 AND d.status = 'approved' AND d.replaced_at IS NULL
             GROUP BY d.id HAVING count(e.id) FILTER (e.id = e.newest) = 0 AND (count(e.id) = 0) = $3`, [output.project_id, documentId, !entries.length])).map((d) => d.id as number));
      }),
  };
}
export type Records = ReturnType<typeof createRecords>;

async function decide(q: Query, id: number, d: { approved: boolean; by: string; note?: string }) {
  const row = await one(q, "documents", id);
  check(row.status === "waiting" && !row.replaced_at, "This was already decided, or a newer version replaced it");
  check(d.approved || d.note?.trim(), "Rejecting needs a reason");
  filled({ "who decided": d.by });
  await q(`UPDATE documents SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`, [
    id, d.approved ? "approved" : "rejected", d.by, d.note,
  ]);
  return row;
}

const explaining = async (q: Query, output: Row) => (await q("SELECT 1 FROM jobs WHERE run_id = $1 AND kind = 'explain'", [output.created_by_run])).length > 0;

/** Functions this job wrote must be documented; any other function in the build may be. A job that explains must cover all of them. */
async function functionsInBuild(q: Query, output: Row) {
  const rows = await q(
    `SELECT f.id, f.kind, v.created_by_run FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id
     JOIN functions f ON f.id = v.function_id WHERE o.output_id = $1 ORDER BY f.id`,
    [output.id],
  );
  const explains = await explaining(q, output);
  return {
    all: rows.map((r) => r.id as number),
    required: rows.filter((r) => explains || (r.kind === "function" && r.created_by_run === output.created_by_run)).map((r) => r.id as number),
  };
}

async function split(q: Query, output: Row, markdown: string, key: string) {
  const { all, required } = await functionsInBuild(q, output);
  const known = await q("SELECT id FROM functions WHERE project_id = $1", [output.project_id]);
  const cut = splitDocument(markdown, key, { required: fnIds(required), inBuild: fnIds(all), inProject: fnIds(known.map((f) => f.id)) });
  check(cut.ok, `The document can't be split:\n${cut.ok ? "" : cut.errors.join("\n")}`);
  return cut;
}
