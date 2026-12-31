import { createHash } from "node:crypto";
import type { Db, Query, Row } from "./db.ts";
import { blobValue, listValue } from "./duckdb.ts";
import { newSplitKey, splitDocument } from "./split.ts";

export type Piece = { name: string; file: string; kind?: "function" | "rest of file"; entryPoint?: boolean; code: string };
export type Link = { caller: { name: string; file: string }; called: { name: string; file: string }; /** What found it: a language's own tool, or "name". */ by?: string };
export type Item = { key: string; description: string; howChecked: string; passCondition: string };

export type Job = {
  kind: "build" | "explain"; batch: number | null; more: number; path: string | null; /** Explains all of the project again. */ full_pass: boolean;
  id: number; project_id: number; run_id: number; agent_id: string | null; model: string; stage: string; paused_stage: string | null; note: string;
  scope_id: number | null; output_id: number | null; document_id: number | null; split_key: string | null; plan: string | null;
  /** Commands, as JSON lists: what the agent asked for with its scope, and what a person approved. */ asked: string | null; allowed: string | null;
};
export type JobRow = Job & { task: string; tokens_in: number; tokens_out: number; folder: string; project: string };

/** A test as it can be put back later: its command and the text of everything it lives in. */
export type Parts = { command: string; minutes: number; sources: { source: string; file: string; whole: boolean; code: string[] }[] };
export type SideRun = { kind: "before the build" | "old test"; key: string; name: string; version: number; result: string; error: string | null; guard: string | null };

export const MAX_TRIES = 3;
// One document has to stay readable, and one reading affordable.
const MOST_FUNCTIONS = 30;
const MOST_CODE = 60_000;
/** A written document that waits for its reader keeps nobody else from working. */
export const waits = (j: { kind: string; stage: string }) => j.kind === "explain" && j.stage === "document ready";
const BUSY = "stage NOT IN ('done', 'stopped') AND NOT (kind = 'explain' AND stage = 'document ready')";
const COPY_LIMIT = 1024 * 1024;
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

    createJob: (j: { projectId: number; runId: number; model: string }) =>
      tx(async (q) => {
        const [busy] = await q(`SELECT id FROM jobs WHERE project_id = $1 AND ${BUSY}`, [j.projectId]);
        check(!busy, "This project already has an open job. Finish or stop it first.");
        return insert(q, "jobs", { project_id: j.projectId, run_id: j.runId, model: j.model, stage: "scoping" });
      }),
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
        const task = overview ? "Explain how the whole project fits together" : `Explain ${file}: ${now} functions${left ? `, ${left} more in this file are left for a next job` : ""}`;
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
    /** The code a job explains, for a model that can't look for itself. */
    // Each with its number: with the name alone, the model once wrote every note under the function after it.
    codeToExplain: (outputId: number) =>
      tx(async (q) => (await q(
        `SELECT f.id, f.name, v.code_text AS code FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id JOIN functions f ON f.id = v.function_id WHERE o.output_id = $1 ORDER BY f.id`, [outputId],
      )).map((f) => `// fn_${f.id} ${f.name}\n${f.code}`).join("\n\n")),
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
    scope: (scopeId: number) =>
      tx(async (q) => {
        const s = await one(q, "scopes", scopeId);
        const items = await q("SELECT * FROM scope_items WHERE scope_id = $1 ORDER BY id", [scopeId]);
        return {
          version: s.version as number, goal: s.goal as string, outOfScope: s.out_of_scope as string, status: s.status as string,
          decidedBy: s.decided_by as string | null, note: s.decision_note as string | null,
          items: items.map((i) => ({ id: i.id as number, key: i.item_key as string, description: i.description as string, howChecked: i.how_checked as string, passCondition: i.pass_condition as string })),
        };
      }),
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
    /** Every failure of a job, oldest first. */
    failures: (runId: number) =>
      tx(async (q) => (await q(
        `SELECT o.loop_number AS try, i.item_key AS key, r.result, r.error FROM test_runs r JOIN outputs o ON o.id = r.output_id
         JOIN scope_items i ON i.id = r.scope_item_id WHERE o.created_by_run = $1 AND r.result <> 'passed' ORDER BY r.id`, [runId],
      )) as { try: number; key: string; result: string; error: string }[]),
    /** Tests this job changed after first writing them. */
    changedTests: (runId: number) =>
      tx(async (q) => (await q("SELECT name, count(*)::INTEGER AS versions FROM tests WHERE created_by_run = $1 GROUP BY name HAVING count(*) > 1 ORDER BY name", [runId])) as { name: string; versions: number }[]),
    /** The code now current under a function name in this project, for tests that live in the code itself. */
    codeOf: (projectId: number, name: string) =>
      tx(async (q) => (await q(
        `SELECT v.code_text AS code, f.file_path AS file FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL
         WHERE f.project_id = $1 AND f.name = $2 AND f.removed_at IS NULL ORDER BY f.id`, [projectId, name],
      )) as { code: string; file: string }[]),
    testParts: (testId: number) =>
      tx(async (q) => {
        const [row] = await q("SELECT parts FROM test_parts WHERE test_id = $1", [testId]);
        return row ? (JSON.parse(row.parts) as Parts) : null;
      }),
    /** The version of a test that last ran before the build, which is the one whose failure was seen. */
    provenTest: (runId: number, name: string) =>
      tx(async (q) => {
        const [row] = await q(
          `SELECT t.id, t.version FROM side_runs s JOIN tests t ON t.id = s.test_id WHERE s.created_by_run = $1 AND s.kind = 'before the build' AND t.name = $2 ORDER BY s.id DESC LIMIT 1`, [runId, name]);
        return row ? { id: row.id as number, version: row.version as number } : null;
      }),
    recordSideRun: (r: { runId: number; kind: SideRun["kind"]; outputId?: number; itemId: number; testId: number; result: string; error?: string; guard?: string }) =>
      tx(async (q) => {
        const item = await one(q, "scope_items", r.itemId);
        check((await one(q, "tests", r.testId)).project_id === item.project_id, "That test belongs to another project");
        return insert(q, "side_runs", { project_id: item.project_id, created_by_run: r.runId, kind: r.kind, output_id: r.outputId, scope_item_id: r.itemId, test_id: r.testId, result: r.result, error: r.error, guard_reason: r.guard });
      }),
    /** The last run of each kind for every test of a job; old tests only for this build. */
    sideRuns: (runId: number, outputId: number | null) =>
      tx(async (q) => (await q(
        `SELECT s.kind, i.item_key AS key, t.name, t.version, s.result, s.error, s.guard_reason AS guard FROM side_runs s JOIN tests t ON t.id = s.test_id JOIN scope_items i ON i.id = s.scope_item_id
         WHERE s.created_by_run = $1 AND (s.output_id IS NULL OR s.output_id = $2) QUALIFY row_number() OVER (PARTITION BY s.kind, t.name, i.item_key ORDER BY s.id DESC) = 1 ORDER BY s.kind, i.item_key, t.name`,
        [runId, outputId])) as SideRun[]),

    /** Makes a run for every subagent Paseo lists that has none yet. */
    noteSubagents: (runId: number, found: { id: string; task: string; model?: string }[]) =>
      tx(async (q) => {
        const parent = await one(q, "agent_runs", runId);
        const known = new Set((await q("SELECT s.paseo_id FROM subagents s JOIN agent_runs r ON r.id = s.run_id WHERE r.parent_run_id = $1", [runId])).map((r) => r.paseo_id));
        for (const s of found.filter((f) => !known.has(f.id))) {
          const id = await insert(q, "agent_runs", { project_id: parent.project_id, parent_run_id: runId, agent: "subagent", model: s.model, task: s.task || "(not named)" });
          await q("INSERT INTO subagents VALUES ($1, $2)", [id, s.id]);
        }
      }),
    subagents: (runId: number) =>
      tx(async (q) => (await q(
        `SELECT id, task, status, result_type AS type, result AS summary, sources, problems, used_by_parent AS used, used_reason AS reason FROM agent_runs WHERE parent_run_id = $1 ORDER BY id`, [runId],
      )) as { id: number; task: string; status: string; type: string | null; summary: string | null; sources: string | null; problems: string | null; used: boolean | null; reason: string | null }[]),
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

    startRun: (r: { projectId: number; parentRunId?: number; agent: string; model?: string; task: string }) =>
      tx(async (q) => {
        if (r.parentRunId) {
          const parent = await one(q, "agent_runs", r.parentRunId);
          check(parent.project_id === r.projectId, "The parent run belongs to another project");
        }
        return insert(q, "agent_runs", {
          project_id: r.projectId, parent_run_id: r.parentRunId, agent: r.agent, model: r.model, task: r.task,
        });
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

    recordSubagentReport: (
      runId: number,
      r: { type: "research" | "code" | "test" | "review"; summary: string; sources: string; problems: string; used: boolean; usedReason: string },
    ) =>
      tx(async (q) => {
        check((await one(q, "agent_runs", runId)).parent_run_id, "Only a subagent hands in a subagent report");
        filled({ summary: r.summary, usedReason: r.usedReason });
        await q(
          `UPDATE agent_runs SET status = 'finished', ended_at = now(), result_type = $2, result = $3, sources = $4, problems = $5, used_by_parent = $6, used_reason = $7 WHERE id = $1`,
          [runId, r.type, r.summary, r.sources, r.problems, r.used, r.usedReason],
        );
      }),

    draftScope: (s: { projectId: number; runId?: number; goal: string; outOfScope: string; items: Item[] }) =>
      tx(async (q) => {
        filled({ goal: s.goal, "out of scope": s.outOfScope });
        check(s.items.length, "A scope needs at least one item");
        check(new Set(s.items.map((i) => i.key)).size === s.items.length, "Two scope items have the same key");
        for (const i of s.items) filled({ [`${i.key} description`]: i.description, [`${i.key} how checked`]: i.howChecked, [`${i.key} pass condition`]: i.passCondition });
        // An approved scope stays current until its replacement is approved.
        await q("UPDATE scopes SET replaced_at = now() WHERE project_id = $1 AND replaced_at IS NULL AND status <> 'approved'", [s.projectId]);
        const [last] = await q("SELECT coalesce(max(version), 0)::INTEGER AS v FROM scopes WHERE project_id = $1", [s.projectId]);
        const base = { project_id: s.projectId, created_by_run: s.runId };
        const id = await insert(q, "scopes", { ...base, version: last!.v + 1, goal: s.goal, out_of_scope: s.outOfScope });
        for (const i of s.items)
          await insert(q, "scope_items", {
            ...base, scope_id: id, item_key: i.key, description: i.description, how_checked: i.howChecked, pass_condition: i.passCondition,
          });
        return id;
      }),

    decideScope: (scopeId: number, d: { approved: boolean; by: string; note?: string }) =>
      tx(async (q) => {
        const scope = await decide(q, "scopes", scopeId, d);
        if (d.approved)
          await q("UPDATE scopes SET replaced_at = now() WHERE project_id = $1 AND id <> $2 AND replaced_at IS NULL", [scope.project_id, scopeId]);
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

    recordBuild: (b: { runId: number; scopeId: number; location: string; whatChanged: string; why: string; knownGaps: string }) =>
      tx(async (q) => {
        const run = await one(q, "agent_runs", b.runId);
        const scope = await one(q, "scopes", b.scopeId);
        check(!run.parent_run_id, "A subagent can't hand in the finished build");
        check(run.project_id === scope.project_id, "The run and the scope belong to different projects");
        check(scope.status === "approved" && !scope.replaced_at, "The scope isn't approved, or a newer one replaced it");
        filled({ "what changed": b.whatChanged, why: b.why, "known gaps": b.knownGaps });
        const [tries] = await q("SELECT count(*)::INTEGER AS n FROM outputs WHERE created_by_run = $1", [b.runId]);
        check(tries!.n < MAX_TRIES, `This job already used its ${MAX_TRIES} tries`);
        const code = await q(
          `SELECT v.id, v.fingerprint FROM function_versions v JOIN functions f ON f.id = v.function_id
           WHERE f.project_id = $1 AND v.replaced_at IS NULL AND f.removed_at IS NULL ORDER BY v.id`,
          [run.project_id],
        );
        check(code.length, "There is no scanned code to build from");
        const id = await insert(q, "outputs", {
          project_id: run.project_id, created_by_run: b.runId, scope_id: b.scopeId, loop_number: tries!.n + 1, location: b.location,
          fingerprint: fingerprint(code.map((c) => c.fingerprint).join()), what_changed: b.whatChanged, why: b.why, known_gaps: b.knownGaps,
        });
        await q(
          `INSERT INTO output_functions SELECT $1::INTEGER, v.id FROM function_versions v JOIN functions f ON f.id = v.function_id
           WHERE f.project_id = $2 AND v.replaced_at IS NULL AND f.removed_at IS NULL ORDER BY v.id`,
          [id, run.project_id],
        );
        return id;
      }),

    saveTest: (t: { projectId: number; runId?: number; name: string; code: string; parts?: Parts }) =>
      tx(async (q) => {
        const id = await saveVersion(q, "tests", t, fingerprint(t.code), { code_text: t.code });
        if (t.parts) await q("INSERT INTO test_parts VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, JSON.stringify(t.parts)]);
        return id;
      }),

    saveTestData: (t: { projectId: number; runId?: number; name: string; location: string; bytes: Uint8Array }) =>
      tx((q) =>
        saveVersion(q, "test_data", t, fingerprint(t.bytes), {
          location: t.location, size_bytes: t.bytes.byteLength,
          content: t.bytes.byteLength <= COPY_LIMIT ? blobValue(t.bytes) : null,
        }),
      ),

    /** ranVersions: the function versions that test coverage saw. Constants in the same files are added here. */
    recordTestRun: (r: {
      outputId: number; itemId: number; testId?: number; testDataId?: number;
      result: "passed" | "failed" | "could not check"; error?: string; decidedBy?: string; ranVersions?: number[];
    }) =>
      tx(async (q) => {
        const output = await one(q, "outputs", r.outputId);
        const item = await one(q, "scope_items", r.itemId);
        check(item.scope_id === output.scope_id, "That scope item isn't part of this build's scope");
        check(r.testId || r.decidedBy, "A result needs a test, or the person who checked it by hand");
        check(!(r.decidedBy && r.result === "could not check"), "A check by hand must be passed or failed");
        check(r.result === "passed" || r.error?.trim(), "Say what failed, or why it couldn't be checked");
        for (const [table, id] of [["tests", r.testId], ["test_data", r.testDataId]] as const)
          if (id) check((await one(q, table, id)).project_id === output.project_id, `That row in ${table} belongs to another project`);
        const ran = [...new Set(r.ranVersions ?? [])];
        const id = await insert(q, "test_runs", {
          project_id: output.project_id, created_by_run: output.created_by_run, output_id: r.outputId, scope_item_id: r.itemId,
          test_id: r.testId, test_data_id: r.testDataId, result: r.result, error: r.error, decided_by: r.decidedBy,
        });
        if (ran.length) {
          const inBuild = await q(
            `SELECT v.id, f.file_path, f.kind FROM output_functions o JOIN function_versions v ON v.id = o.function_version_id
             JOIN functions f ON f.id = v.function_id WHERE o.output_id = $1`,
            [r.outputId],
          );
          const files = new Set(inBuild.filter((f) => ran.includes(f.id)).map((f) => f.file_path));
          check(ran.every((v) => inBuild.some((f) => f.id === v)), "The test ran code that isn't in this build");
          const all = inBuild.filter((f) => ran.includes(f.id) || (f.kind === "rest of file" && files.has(f.file_path)));
          await q("INSERT INTO test_run_functions SELECT $1::INTEGER, unnest($2::INTEGER[])", [id, listValue(all.map((f) => f.id))]);
        }
        return id;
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
        const problem = await notPassed(q, output);
        check(!problem, `This build hasn't passed its check: ${problem}`);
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
        const doc = await decide(q, "documents", documentId, d);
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

async function decide(q: Query, table: "scopes" | "documents", id: number, d: { approved: boolean; by: string; note?: string }) {
  const row = await one(q, table, id);
  check(row.status === "waiting" && !row.replaced_at, "This was already decided, or a newer version replaced it");
  check(d.approved || d.note?.trim(), "Rejecting needs a reason");
  filled({ "who decided": d.by });
  await q(`UPDATE ${table} SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`, [
    id, d.approved ? "approved" : "rejected", d.by, d.note,
  ]);
  return row;
}

async function saveVersion(
  q: Query, table: "tests" | "test_data", t: { projectId: number; runId?: number; name: string }, print: string, rest: Record<string, unknown>,
): Promise<number> {
  const [old] = await q(`SELECT id, version, fingerprint FROM ${table} WHERE project_id = $1 AND name = $2 AND replaced_at IS NULL`, [t.projectId, t.name]);
  if (old?.fingerprint === print) return old.id;
  if (old) await q(`UPDATE ${table} SET replaced_at = now() WHERE id = $1`, [old.id]);
  return insert(q, table, {
    project_id: t.projectId, created_by_run: t.runId, name: t.name, version: (old?.version ?? 0) + 1, fingerprint: print, ...rest,
  });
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

/** Uses the latest run of each test. A check by hand replaces the run of the same test. Returns the first scope item that keeps this build from passing, or null. */
async function notPassed(q: Query, output: Row): Promise<string | null> {
  const [bad] = await q(
    `WITH latest AS (SELECT r.* FROM test_runs r LEFT JOIN tests t ON t.id = r.test_id WHERE r.output_id = $1
       QUALIFY row_number() OVER (PARTITION BY r.scope_item_id, coalesce(t.name, '') ORDER BY r.id DESC) = 1)
     SELECT i.item_key, coalesce(l.result, 'not checked') AS result FROM scope_items i LEFT JOIN latest l ON l.scope_item_id = i.id
     WHERE i.scope_id = $2 AND l.result IS DISTINCT FROM 'passed' ORDER BY i.id LIMIT 1`,
    [output.id, output.scope_id],
  );
  return bad ? `${bad.item_key} ${bad.result}` : null;
}
