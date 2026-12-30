import type { Db, Query, Row } from "./db.ts";
import { listValue } from "./duckdb.ts";
import { difference } from "./lookup.ts";

// Everything here is worked out when asked and never stored, so it can't go stale.

const CURRENT = `functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL`;

/** The code a run proves: what coverage saw, or the whole build when nothing was recorded (checks by hand). */
const PROVEN_CODE = `
  SELECT test_run_id, function_version_id FROM test_run_functions
  UNION ALL
  SELECT r.id, o.function_version_id FROM test_runs r JOIN output_functions o ON o.output_id = r.output_id
  WHERE NOT EXISTS (SELECT 1 FROM test_run_functions x WHERE x.test_run_id = r.id)`;

export type ItemStatus = "proven" | "failed" | "could not check" | "untested" | "needs a new test run";
const WORST: ItemStatus[] = ["failed", "could not check", "needs a new test run", "proven"];

async function scopeStatus(q: Query, projectId: number) {
  const items = await q(
    `SELECT i.* FROM scope_items i JOIN scopes s ON s.id = i.scope_id
     WHERE s.project_id = $1 AND s.status = 'approved' AND s.replaced_at IS NULL ORDER BY i.id`,
    [projectId],
  );
  // A run still counts for a newer scope only if the item says exactly the same thing.
  const runs = await q(
    `WITH latest AS (
       SELECT now_i.id AS item_id, r.*, t.name AS test_name, t.version AS test_version FROM test_runs r
       JOIN scope_items i ON i.id = r.scope_item_id
       JOIN scope_items now_i ON now_i.project_id = i.project_id AND now_i.item_key = i.item_key AND now_i.description = i.description
         AND now_i.how_checked = i.how_checked AND now_i.pass_condition = i.pass_condition
       JOIN scopes s ON s.id = now_i.scope_id AND s.status = 'approved' AND s.replaced_at IS NULL
       LEFT JOIN tests t ON t.id = r.test_id
       WHERE r.project_id = $1
       QUALIFY row_number() OVER (PARTITION BY now_i.id, coalesce(t.name, '') ORDER BY r.id DESC) = 1)
     SELECT l.*, (
       EXISTS (SELECT 1 FROM tests t WHERE t.id = l.test_id AND t.replaced_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM test_data d WHERE d.id = l.test_data_id AND d.replaced_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM (${PROVEN_CODE}) p JOIN function_versions v ON v.id = p.function_version_id
         JOIN functions f ON f.id = v.function_id
         WHERE p.test_run_id = l.id AND (v.replaced_at IS NOT NULL OR f.removed_at IS NOT NULL))) AS is_old
     FROM latest l ORDER BY l.id`,
    [projectId],
  );
  return items.map((item) => {
    const proof = runs
      .filter((r) => r.item_id === item.id)
      .map((r) => ({
        runId: r.id as number,
        outputId: r.output_id as number,
        status: (r.result === "passed" && r.is_old ? "needs a new test run" : r.result === "passed" ? "proven" : r.result) as ItemStatus,
        checkedBy: r.decided_by ? String(r.decided_by) : `${r.test_name} v${r.test_version}`,
        error: r.error as string | null,
      }));
    const status: ItemStatus = WORST.find((s) => proof.some((p) => p.status === s)) ?? "untested";
    return { key: item.item_key as string, description: item.description as string, passCondition: item.pass_condition as string, status, proof };
  });
}

/** Every run in order, with what was different from the run before it for the same item and test. */
async function history(q: Query, projectId: number, filter: { itemKey?: string; functionId?: number }) {
  const runs = await q(
    `SELECT r.*, i.item_key, t.name AS test_name, t.version AS test_version, d.name AS data_name, d.version AS data_version
     FROM test_runs r JOIN scope_items i ON i.id = r.scope_item_id LEFT JOIN tests t ON t.id = r.test_id
     LEFT JOIN test_data d ON d.id = r.test_data_id WHERE r.project_id = $1 ORDER BY r.id`,
    [projectId],
  );
  const code = new Map<number, Map<number, Row>>();
  for (const c of await q(
    `SELECT p.test_run_id, v.function_id, v.id AS version_id, v.version, f.name FROM (${PROVEN_CODE}) p
     JOIN function_versions v ON v.id = p.function_version_id JOIN functions f ON f.id = v.function_id WHERE v.project_id = $1`,
    [projectId],
  )) {
    if (!code.has(c.test_run_id)) code.set(c.test_run_id, new Map());
    code.get(c.test_run_id)!.set(c.function_id, c);
  }
  const before = new Map<string, Row>();
  // Runs in the same two builds share one comparison.
  const diffs = new Map<string, Map<number, string>>();
  async function buildDiff(a: number, b: number) {
    const key = `${a}-${b}`;
    if (!diffs.has(key)) {
      const rows = await q(
        `SELECT v.function_id AS id, any_value(f.name) AS name FROM output_functions o
         JOIN function_versions v ON v.id = o.function_version_id JOIN functions f ON f.id = v.function_id
         WHERE o.output_id IN ($1, $2) GROUP BY 1 HAVING count(*) <> 2 OR min(v.id) <> max(v.id)`,
        [a, b],
      );
      diffs.set(key, new Map(rows.map((r) => [r.id, r.name])));
    }
    return diffs.get(key)!;
  }
  const story = [];
  for (const r of runs) {
    const stream = `${r.item_key}\n${r.test_name ?? ""}`;
    const old = before.get(stream);
    before.set(stream, r);
    const now = code.get(r.id) ?? new Map<number, Row>();
    const then = old ? (code.get(old.id) ?? new Map<number, Row>()) : new Map<number, Row>();
    // Compare the builds, not the coverage: a test can take another path through code nobody changed.
    const ran = [...new Set([...now.keys(), ...then.keys()])];
    const differs = old && old.output_id !== r.output_id ? await buildDiff(old.output_id, r.output_id) : new Map<number, string>();
    const changedCode = ran.filter((f) => differs.has(f)).map((f) => differs.get(f)!).sort();
    const otherChanged = old && (old.test_id !== r.test_id || old.test_data_id !== r.test_data_id);
    story.push({
      runId: r.id as number,
      outputId: r.output_id as number,
      item: r.item_key as string,
      result: r.result as string,
      error: r.error as string | null,
      code: [...now.values()].map((c) => `${c.name} v${c.version}`).sort(),
      test: r.test_id ? `${r.test_name} v${r.test_version}` : `checked by ${r.decided_by}`,
      data: r.test_data_id ? `${r.data_name} v${r.data_version}` : null,
      changedCode,
      meaning: meaning(old, r, changedCode.length > 0, !!otherChanged),
      functions: now,
    });
  }
  return story
    .filter((s) => (filter.itemKey ? s.item === filter.itemKey : true) && (filter.functionId ? s.functions.has(filter.functionId) : true))
    .map(({ functions: _, ...s }) => s);
}

function meaning(old: Row | undefined, now: Row, codeChanged: boolean, otherChanged: boolean): string {
  if (!old) return "First run";
  if (old.result === "could not check" || now.result === "could not check") return "Nothing to compare";
  if (old.result === now.result) return "Same result as before";
  if (otherChanged) return "Unclear: the test or its data changed too";
  if (codeChanged) return "The code change caused it";
  if (old.decided_by || now.decided_by) return "Decided by hand";
  return "Unreliable: nothing changed, but the result did";
}

/** Matches a full path, or just its end: middleware.rs finds src/http/middleware.rs but not my_middleware.rs. */
const IN_FILE = `(f.file_path = $3 OR ends_with(f.file_path, '/' || $3))`;

/** The full name, or its end: Dread and GraveRoad.Dread both find GraveRoad.Dread, and Wage finds every Wage(...). */
async function find(q: Query, projectId: number, name: string, file?: string) {
  const found = await q(
    `SELECT f.*, v.id AS version_id, v.version, v.code_text FROM ${CURRENT}
     WHERE f.project_id = $1 AND (f.name = $2 OR 'fn_' || f.id = $2 OR ends_with(split_part(f.name, '(', 1), '.' || $2) OR split_part(f.name, '(', 1) = $2)
       AND ($3::VARCHAR IS NULL OR ${IN_FILE}) ORDER BY f.removed_at NULLS FIRST, f.file_path`,
    [projectId, name, file ?? null],
  );
  // An agent often puts the file's name where the class belongs: Dragons.Scorch for Dragon.Scorch.
  if (!found.length && /^[^(]+\./.test(name)) return find(q, projectId, name.split("(")[0]!.split(".").at(-1)!, file);
  if (!found.length) throw new Error(`No function named ${name}`);
  // A removed function is only meant when nothing by that name is left; an exact name beats a partial one.
  const here = found.filter((f) => !f.removed_at);
  const exact = (here.length ? here : found).filter((f) => f.name === name);
  const fits = exact.length ? exact : here.length ? here : found;
  if (fits.length === 1) return fits[0]!;
  // One name with several parameter lists in one file: whoever asks for the name means all of them.
  const base = (f: (typeof fits)[number]) => `${f.file_path} ${(f.name as string).split("(")[0]}`;
  const same = new Set(fits.map(base)).size === 1 ? fits.map((f) => `fn_${f.id}`) : undefined;
  const list = fits.slice(0, 20).map((f) => `${f.name} (fn_${f.id}) in ${f.file_path}`).join("; ");
  throw Object.assign(new Error(`${name} is in more than one ${new Set(fits.map((f) => f.name)).size > 1 ? "place" : "file"}, say which: ${list}`), { same });
}

const DOC_STATUS = `CASE
  WHEN f.removed_at IS NOT NULL THEN 'function removed'
  WHEN e.id IS NULL THEN 'not documented'
  WHEN ev.replaced_at IS NOT NULL THEN 'out of date'
  WHEN EXISTS (SELECT 1 FROM function_links l JOIN functions c ON c.id = l.called_function_id
    LEFT JOIN function_versions cv ON cv.function_id = c.id AND cv.id > d.output_id
    WHERE l.caller_version_id = ev.id AND l.is_active AND (cv.id IS NOT NULL OR c.removed_at IS NOT NULL))
    THEN 'check: something it calls changed'
  ELSE 'current' END`;
/** Characters of documents in one book of notes: about 20,000 tokens, two minutes for the model on this PC to read once. */
const BOOK = 90_000;
/** The same for code, which takes more tokens for its length. */
const CODE_BOOK = 70_000;
const LATEST_ENTRY = `
  LEFT JOIN (SELECT e.*, v.function_id FROM doc_entries e JOIN function_versions v ON v.id = e.function_version_id
    QUALIFY row_number() OVER (PARTITION BY v.function_id ORDER BY e.id DESC) = 1) e ON e.function_id = f.id
  LEFT JOIN function_versions ev ON ev.id = e.function_version_id LEFT JOIN documents d ON d.id = e.document_id`;

/** The documentation of the version that is current. */
const TOLD = `LEFT JOIN (SELECT v.function_id, max(e.id) AS id FROM doc_entries e JOIN function_versions v ON v.id = e.function_version_id WHERE v.replaced_at IS NULL GROUP BY ALL) e ON e.function_id = f.id`;

const SMALL = new Set("a an and are as at be by do does for from how in is it of on or that the this to what when where which who why with".split(" "));
/** Words without their endings, so that "remembers" also finds "remembered". */
export const isTest = (file: string) => /(^|[/_.-])(tests?|specs?)([/_.-]|$)/i.test(file) || /Tests?\.\w+$/.test(file);
const stems = (text: string) =>
  [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).filter((w) => w && !SMALL.has(w)).map((w) => (/^\p{L}{5,}$/u.test(w) ? w.replace(/(ing|ed|es|s|e|ly)$/, "") : w.length === 4 ? w.replace(/([^s])s$/, "$1") : w)))].slice(0, 8);

export function createAnswers(db: Db) {
  const { tx } = db;
  return {
    /** Question 1: does the product match the scope, and what proves it? */
    scopeStatus: (projectId: number) => tx((q) => scopeStatus(q, projectId)),

    /** Question 2: how does this function work, and why? */
    explain: (projectId: number, name: string, file?: string) =>
      tx(async (q) => {
        const f = await find(q, projectId, name, file);
        const [doc] = await q(`SELECT e.explanation, e.entry_type, e.tags, e.document_id, ${DOC_STATUS} AS status FROM functions f ${LATEST_ENTRY} WHERE f.id = $1`, [f.id]);
        const versions = await q("SELECT version, change_reason, created_at, replaced_at FROM function_versions WHERE function_id = $1 ORDER BY version DESC", [f.id]);
        const calls = await q(
          "SELECT c.name FROM function_links l JOIN functions c ON c.id = l.called_function_id WHERE l.caller_version_id = $1 AND l.is_active AND c.kind = 'function' ORDER BY 1",
          [f.version_id],
        );
        const tried = await q("SELECT note FROM rejected_attempts WHERE function_id = $1 ORDER BY id", [f.id]);
        const items = await itemsRunning(q, projectId, [f.id]);
        return {
          id: f.id as number, documentId: doc!.document_id as number | null, name: f.name as string, file: f.file_path as string, version: f.version as number, code: f.code_text as string,
          docStatus: doc!.status as string, explanation: doc!.explanation as string | null, type: doc!.entry_type as string | null,
          tags: (doc!.tags ?? []) as string[], versions, calls: calls.map((c) => c.name as string),
          calledBy: (await callers(q, projectId, f.id)).filter((c) => c.steps === 1).map(({ name, file }) => ({ name, file })),
          proof: items, triedBefore: tried.map((t) => t.note as string),
        };
      }),

    /** Every job, newest first. */
    threads: () =>
      tx(async (q) => (await q(
        `SELECT j.id, p.name AS project, coalesce((SELECT regexp_extract(d.full_text, '(?m)^# (.+)$', 1) FROM documents d WHERE d.id = j.document_id), '') AS title, r.task, j.stage, j.model, j.kind, epoch_ms(j.created_at)::DOUBLE AS at, r.tokens_in AS "tokensIn", r.tokens_out AS "tokensOut" FROM jobs j JOIN projects p ON p.id = j.project_id JOIN agent_runs r ON r.id = j.run_id ORDER BY j.id DESC`,
      )).map((j) => ({ ...j, tokensIn: Number(j.tokensIn), tokensOut: Number(j.tokensOut) })) as { id: number; project: string; title: string; task: string; stage: string; model: string; kind: string; at: number; tokensIn: number; tokensOut: number }[]),

    /** One job as a tree: its scopes, the tests before the build, each try with its test runs and changed functions, the subagents and the documents. */
    thread: (jobId: number) =>
      tx(async (q) => {
        const [job] = await q("SELECT run_id, kind FROM jobs WHERE id = $1", [jobId]);
        if (!job) throw new Error(`There is no job ${jobId}`);
        const by = async (sql: string) => q(sql, [job.run_id]);
        const scopes = await by("SELECT id, version, goal, status, decided_by, decision_note FROM scopes WHERE created_by_run = $1 ORDER BY id");
        const sides = await by(`SELECT s.id, s.kind, s.output_id, i.item_key, t.name, t.version, s.result, s.error, s.guard_reason FROM side_runs s JOIN tests t ON t.id = s.test_id JOIN scope_items i ON i.id = s.scope_item_id WHERE s.created_by_run = $1 ORDER BY s.id`);
        const builds = await by("SELECT id, loop_number, what_changed, why, known_gaps FROM outputs WHERE created_by_run = $1 ORDER BY id");
        const runs = await by(`SELECT r.id, r.output_id, i.item_key, t.name, t.version, r.result, r.error, r.decided_by FROM test_runs r JOIN scope_items i ON i.id = r.scope_item_id LEFT JOIN tests t ON t.id = r.test_id WHERE r.created_by_run = $1 ORDER BY r.id`);
        // A version belongs to the first build it was in.
        const changed = await by(
          `SELECT min(o.output_id) AS output_id, f.id, f.name, f.kind, f.file_path, v.version FROM function_versions v JOIN functions f ON f.id = v.function_id JOIN output_functions o ON o.function_version_id = v.id
           WHERE v.created_by_run = $1 GROUP BY f.id, f.name, f.kind, f.file_path, v.version ORDER BY f.file_path, f.name`);
        const helpers = await by("SELECT id, task, result_type, result, used_by_parent, used_reason FROM agent_runs WHERE parent_run_id = $1 ORDER BY id");
        const documents = await by("SELECT id, version, status, decided_by, decision_note FROM documents WHERE created_by_run = $1 ORDER BY id");
        const before = sides.filter((s) => s.kind === "before the build");
        const last = (s: Row, i: number) => !before.slice(i + 1).some((o) => o.name === s.name && o.item_key === s.item_key);
        const decided = (r: Row) => `${r.status}${r.decided_by ? ` by ${r.decided_by}` : ""}${r.decision_note ? `: ${r.decision_note}` : ""}`;
        const run = (r: Row) => ({ id: r.id as number, title: `${r.item_key} ${r.name ? `${r.name} v${r.version}` : `checked by ${r.decided_by}`}`, result: r.result as string, detail: (r.guard_reason ? `Guard: ${r.guard_reason}` : r.error) as string | null });
        return {
          scopes: (job.kind === "explain" ? [] : scopes).map((s) => ({ id: s.id as number, title: `Scope v${s.version}`, result: s.status as string, detail: `${s.goal}\n${decided(s)}` })),
          // Only the last round counts; the ones before were sent back.
          before: before.filter(last).map((s) => ({ ...run(s), result: s.guard_reason ? "passed already, it guards" : s.result === "failed" ? "failed, as it should" : (s.result as string), detail: [s.guard_reason && `Guard: ${s.guard_reason}`, s.error].filter(Boolean).join("\n") || null })),
          sentBack: before.filter((s, i) => !last(s, i)).map((s) => ({ ...run(s), detail: s.error as string | null })),
          builds: (job.kind === "explain" ? [] : builds).map((b) => ({
            id: b.id as number, title: `Try ${b.loop_number}`, detail: `What changed: ${b.what_changed}\nWhy: ${b.why}\nKnown gaps: ${b.known_gaps}`,
            runs: runs.filter((r) => r.output_id === b.id).map(run),
            old: sides.filter((s) => s.kind === "old test" && s.output_id === b.id).map(run),
            functions: changed.filter((f) => f.output_id === b.id).map((f) => ({ id: f.id as number, name: `${f.kind === "function" ? f.name : `fields in ${f.file_path}`} v${f.version}` })),
          })),
          subagents: helpers.map((h) => ({ id: h.id as number, title: h.task as string, result: (h.result_type ? `${h.result_type}, ${h.used_by_parent ? "used" : "not used"}` : "not reported yet") as string, detail: [h.result, h.used_reason].filter(Boolean).join("\n") || null })),
          documents: documents.map((d) => ({ id: d.id as number, title: `Document v${d.version}`, result: d.status as string, detail: decided(d) })),
        };
      }),

    /** One level of the tree of all code: the projects, the files of one, or the functions in a file. */
    browse: (projectId?: number, file?: string): Promise<{ id: number; name: string; detail: string; folder?: string; n?: number; told?: number; missing?: number; at?: number }[]> =>
      tx(async (q) => {
        if (!projectId)
          return (await q(`SELECT p.id, p.name, p.language, p.folder, p.last_opened_at, count(f.id)::INTEGER AS n, count(e.id)::INTEGER AS told FROM projects p LEFT JOIN functions f ON f.project_id = p.id AND f.kind = 'function' AND f.removed_at IS NULL ${TOLD} GROUP BY ALL ORDER BY p.name`))
            .map((p) => ({ id: p.id as number, name: p.name as string, folder: p.folder as string, n: p.n as number, told: p.told as number, at: +(p.last_opened_at as Date), detail: p.language as string }));
        if (!file)
          return (await q(`SELECT file_path AS name, count(*) FILTER (kind = 'function')::INTEGER AS n, count(e.id) FILTER (kind = 'function')::INTEGER AS told, count(*) FILTER (kind = 'function' AND e.id IS NULL)::INTEGER AS missing FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL ${TOLD} WHERE f.project_id = $1 AND f.removed_at IS NULL GROUP BY file_path ORDER BY file_path`, [projectId]))
            .map((f) => ({ id: 0, name: f.name as string, n: f.n as number, told: f.told as number, missing: f.missing as number, detail: "" }));
        return (await q(
          `SELECT f.id, f.kind, f.name, e.id AS entry FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL LEFT JOIN doc_entries e ON e.function_version_id = v.id
           WHERE f.project_id = $1 AND f.file_path = $2 AND f.removed_at IS NULL QUALIFY row_number() OVER (PARTITION BY f.id ORDER BY e.id DESC) = 1 ORDER BY f.kind, f.name`, [projectId, file],
        )).map((f) => ({ id: f.id as number, name: (f.kind === "function" ? f.name : "Everything outside functions") as string, detail: f.entry || f.kind !== "function" ? "" : "no note" }));
      }),

    /** Finds functions and documents by plain words. What has the most of them comes first; half of them must be there. In one project, or in all. */
    search: (text: string, projectId?: number) =>
      tx(async (q) => {
        const words = stems(text);
        if (!words.length) return { functions: [], documents: [] };
        const values = [projectId ?? null, ...words];
        const score = (weights: [what: string, weight: number][]) => words.map((_, i) => `greatest(${weights.map(([w, n]) => `CASE WHEN contains(lower(coalesce(${w}, '')), $${i + 2}) THEN ${n} ELSE 0 END`).join(", ")})`);
        const rank = (parts: string[]) => `${parts.map((p) => `(${p} > 0)::INTEGER`).join(" + ")} AS had, ${parts.join(" + ")} AS score`;
        const least = Math.ceil(words.length / 2);
        const rows = await q(
          `SELECT * FROM (SELECT f.id, f.name, f.file_path AS file, p.name AS project, e.explanation, ${rank(score([["f.name", 4], ["array_to_string(e.tags, ' ')", 3], ["e.explanation", 2], ["f.file_path", 1]]))}
             FROM functions f JOIN projects p ON p.id = f.project_id
             LEFT JOIN (SELECT v.function_id, d.explanation, d.tags FROM doc_entries d JOIN function_versions v ON v.id = d.function_version_id QUALIFY row_number() OVER (PARTITION BY v.function_id ORDER BY d.id DESC) = 1) e ON e.function_id = f.id
             WHERE f.kind = 'function' AND f.removed_at IS NULL AND ($1::INTEGER IS NULL OR f.project_id = $1))
           WHERE had >= ${least} ORDER BY had DESC, score DESC, explanation IS NULL, NOT (starts_with(lower(name), $2) OR contains(lower(name), '.' || $2)), length(name), name LIMIT 30`, values);
        const documents = await q(
          `SELECT * FROM (SELECT d.id, j.id AS job, p.name AS project, regexp_extract(d.full_text, '(?m)^# (.+)$', 1) AS title, ${rank(score([["regexp_extract(d.full_text, '(?m)^# (.+)$', 1)", 3], ["d.full_text", 1]]))}
             FROM documents d JOIN jobs j ON j.run_id = d.created_by_run JOIN projects p ON p.id = d.project_id
             WHERE d.status = 'approved' AND d.replaced_at IS NULL AND ($1::INTEGER IS NULL OR d.project_id = $1))
           WHERE had >= ${least} ORDER BY had DESC, score DESC, id DESC LIMIT 5`, values);
        return {
          functions: rows.map((r) => {
            const lines = ((r.explanation as string | null) ?? "").split(/(?<=[.!?])\s|\n/).map((l) => ({ l, n: words.filter((w) => l.toLowerCase().includes(w)).length })).sort((x, y) => y.n - x.n);
            const inName = words.every((w) => (r.name as string).toLowerCase().includes(w));
            return { id: r.id as number, name: r.name as string, file: r.file as string, project: r.project as string, why: !inName && lines[0]?.n ? lines[0].l.replaceAll("**", "").trim() : null };
          }),
          documents: documents.map((d) => ({ id: d.id as number, job: d.job as number, title: d.title as string, project: d.project as string })),
        };
      }),

    /** For an agent: the functions that fit these words best. A rare word tells more than a common one, a name more than a line of code, and long functions have every word somewhere. */
    rank: (projectId: number, text: string) =>
      tx(async (q) => {
        const words = stems(text), phrase = text.toLowerCase().trim();
        if (!words.length) return [];
        const rows = await q(
          `SELECT f.id, f.name, f.file_path AS file, f.kind, v.code_text AS code, e.explanation, lower(array_to_string(e.tags, ' ')) AS tags FROM ${CURRENT} ${LATEST_ENTRY}
           WHERE f.project_id = $1 AND f.removed_at IS NULL AND (${words.map((_, i) => `contains(lower(concat_ws(' ', f.name, f.file_path, v.code_text, e.explanation, array_to_string(e.tags, ' '))), $${i + 2})`).join(" OR ")})`,
          [projectId, ...words]);
        const seen = rows.map((r) => {
          const [name, code, told, tags, file] = [r.name, r.code, r.explanation, r.tags, r.file].map((t) => ((t as string | null) ?? "").toLowerCase()) as [string, string, string, string, string];
          const short = 1.5 / (1 + code.length / 3000);
          return { r, code, by: words.map((w) => Math.max(name.includes(w) ? 3 : 0, tags.includes(w) ? 3 : 0, told.includes(w) ? 2 : 0, code.includes(w) ? short : 0, file.includes(w) ? 0.5 : 0)) };
        });
        const rare = words.map((_, i) => Math.log(1 + rows.length / (1 + seen.filter((s) => s.by[i]).length)));
        const best = (parts: string[]) => parts.map((t) => ({ t: t.trim(), n: words.reduce((n, w, i) => n + (t.toLowerCase().includes(w) ? rare[i]! : 0), 0) })).reduce((a, b) => (b.n > a.n ? b : a), { t: "", n: 0 }).t;
        return seen.map((s) => ({ ...s, score: (s.by.reduce((n, x, i) => n + x * rare[i]!, 0) * s.by.filter(Boolean).length / words.length + (words.length > 1 && s.code.includes(phrase) ? 3 : 0)) * (isTest(s.r.file as string) ? 0.3 : 1) }))
          .sort((a, b) => b.score - a.score).slice(0, 8)
          .map(({ r }) => ({ id: r.id as number, name: r.kind === "function" ? (r.name as string) : "outside functions", file: r.file as string, code: r.code as string, line: best((r.code as string).split("\n")), told: best(((r.explanation as string | null) ?? "").split(/(?<=[.!?])\s|\n/)).replaceAll("**", "") }));
      }),

    /** An approved document without its function entries, which are named instead: they can be asked for one by one. */
    document: (projectId: number, id: number) =>
      tx(async (q) => {
        const [d] = await q("SELECT full_text, split_key FROM documents WHERE id = $1 AND project_id = $2 AND status = 'approved'", [id, projectId]);
        if (!d) throw new Error(`There is no approved document ${id} in this project`);
        const entries = await q("SELECT f.id, f.name, f.removed_at, v.replaced_at FROM doc_entries e JOIN function_versions v ON v.id = e.function_version_id JOIN functions f ON f.id = v.function_id WHERE e.document_id = $1 ORDER BY e.id", [id]);
        const names = entries.map((f) => `- ${f.name} (fn_${f.id})${f.removed_at ? ", since removed" : f.replaced_at ? ", since changed" : ""}`).join("\n") || "None";
        const text = (d.full_text as string).replace(/^## Functions[ \t]*\r?$[\s\S]*?(?=^## )/m, () => `## Functions\n\n${names}\n\n`);
        return text.split("\n").filter((l) => !l.includes(d.split_key)).join("\n").trim();
      }),

    /** Functions of a file that hold one of these pieces of text. For an edit: those it was made in. */
    holding: (projectId: number, file: string, lines: string[]) =>
      tx(async (q) => (lines.length ? await q(`SELECT f.id, f.name FROM ${CURRENT} WHERE f.project_id = $1 AND f.file_path = $2 AND f.kind = 'function' AND f.removed_at IS NULL AND len(list_filter($3::VARCHAR[], lambda x: contains(v.code_text, x))) > 0 ORDER BY f.id LIMIT 8`, [projectId, file, listValue(lines)]) : [])
        .map((f) => ({ id: f.id as number, name: f.name as string }))),

    /** The documents of every project, newest first; of each build only its last version. */
    /** For the start page: how far the notes are, and what changed last. */
    home: (projectId: number) =>
      tx(async (q) => {
        const [n] = await q(`SELECT count(e.id)::INTEGER AS told, count(*) FILTER (e.id IS NULL)::INTEGER AS missing
          FROM functions f JOIN function_versions v ON v.function_id = f.id AND v.replaced_at IS NULL ${TOLD} WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL`, [projectId]);
        const [overview] = await q(`SELECT j.id FROM documents d JOIN jobs j ON j.run_id = d.created_by_run AND j.full_pass
          WHERE d.project_id = $1 AND d.status = 'approved' AND d.replaced_at IS NULL AND NOT EXISTS (SELECT 1 FROM doc_entries e WHERE e.document_id = d.id) ORDER BY d.id DESC LIMIT 1`, [projectId]);
        const recent = await q(
          `SELECT f.id, f.name, f.file_path AS file, v.version, epoch_ms(v.created_at)::DOUBLE AS at, e.explanation FROM ${CURRENT} ${LATEST_ENTRY}
           WHERE f.project_id = $1 AND f.kind = 'function' AND f.removed_at IS NULL AND (v.version > 1 OR v.created_at > (SELECT min(created_at) FROM functions WHERE project_id = $1) + INTERVAL 1 MINUTE)
           ORDER BY v.created_at DESC, f.id LIMIT 8`, [projectId]);
        return { told: n!.told as number, missing: n!.missing as number, overview: (overview?.id ?? null) as number | null,
          recent: recent.map((r) => ({ id: r.id as number, name: r.name as string, file: r.file as string, says: firstSentence(r.explanation as string | null), at: r.at as number, isNew: r.version === 1 })) };
      }),
    /** What these functions do, each in a sentence. */
    brief: (ids: number[]) =>
      tx(async (q) => new Map(ids.length ? (await q(`SELECT f.id, e.explanation FROM ${CURRENT} ${LATEST_ENTRY} WHERE f.id IN (${ids.map(Number).join(", ")})`)).map((r) => [r.id as number, firstSentence(r.explanation as string | null)]) : [])),
    documents: () =>
      tx(async (q) => (await q(
        `SELECT j.id AS job, d.project_id AS project, regexp_extract(d.full_text, '(?m)^# (.+)$', 1) AS title, d.version, d.status, epoch_ms(d.created_at)::DOUBLE AS at, (SELECT string_agg(DISTINCT f.file_path, '\n') FROM doc_entries e JOIN function_versions v ON v.id = e.function_version_id JOIN functions f ON f.id = v.function_id WHERE e.document_id = d.id) AS files FROM documents d JOIN jobs j ON j.run_id = d.created_by_run
         WHERE d.replaced_at IS NULL AND (d.status = 'approved' OR j.stage <> 'stopped') ORDER BY d.id DESC`,
      )).map((d) => ({ job: d.job as number, project: d.project as number, title: d.title as string, approved: d.status === "approved", at: d.at as number, files: ((d.files as string | null) ?? "").split("\n").filter(Boolean) }))),

    /** One function for the screen, with where each of its versions came from: job, scope, build, proof, document. */
    card: (functionId: number) =>
      tx(async (q) => {
        const [f] = await q(`SELECT f.*, v.id AS version_id, v.version, v.code_text, e.explanation, (SELECT j.id FROM jobs j WHERE j.run_id = d.created_by_run) AS doc_job, regexp_extract(d.full_text, '(?m)^# (.+)$', 1) AS doc_title, ${DOC_STATUS} AS doc_status FROM ${CURRENT} ${LATEST_ENTRY} WHERE f.id = $1`, [functionId]);
        if (!f) throw new Error(`There is no function ${functionId}`);
        const name = "CASE WHEN f.kind = 'function' THEN f.name ELSE 'fields in ' || f.file_path END AS name";
        const pick = (rows: Row[]) => rows.map((r) => ({ id: r.id as number, name: r.name as string }));
        const uses = await q(`SELECT DISTINCT f.id, ${name} FROM function_links l JOIN functions f ON f.id = l.called_function_id WHERE l.caller_version_id = $1 AND l.is_active ORDER BY 2`, [f.version_id]);
        const usedBy = await q(
          `SELECT DISTINCT f.id, ${name} FROM function_links l JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL
           JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL WHERE l.called_function_id = $1 AND l.is_active AND f.id <> $1 ORDER BY 2`,
          [functionId],
        );
        const versions = await q(
          `SELECT v.id, v.version, v.code_text, v.created_at, j.id AS job_id, r.task, o.id AS output_id, o.loop_number, o.why, s.version AS scope_version, s.decided_by, d.version AS doc_version, d.status AS doc_status, regexp_extract(d.full_text, '(?m)^# (.+)$', 1) AS doc_title
           FROM function_versions v LEFT JOIN agent_runs r ON r.id = v.created_by_run LEFT JOIN jobs j ON j.run_id = r.id
           LEFT JOIN outputs o ON o.id = (SELECT max(x.output_id) FROM output_functions x JOIN outputs y ON y.id = x.output_id WHERE x.function_version_id = v.id AND y.created_by_run = v.created_by_run)
           LEFT JOIN scopes s ON s.id = o.scope_id LEFT JOIN documents d ON d.output_id = o.id AND d.replaced_at IS NULL
           WHERE v.function_id = $1 ORDER BY v.version DESC`,
          [functionId],
        );
        const proof = await q(
          `SELECT r.output_id, r.id, i.item_key, r.result, r.decided_by, t.name AS test_name, t.version AS test_version FROM test_runs r JOIN scope_items i ON i.id = r.scope_item_id
           LEFT JOIN tests t ON t.id = r.test_id WHERE r.output_id IN (SELECT unnest($1::INTEGER[])) ORDER BY r.id`,
          [listValue(versions.flatMap((v) => (v.output_id ? [v.output_id as number] : [])))],
        );
        const tried = await q("SELECT DISTINCT note FROM rejected_attempts WHERE function_id = $1", [functionId]);
        return {
          id: functionId, projectId: f.project_id as number, name: (f.kind === "function" ? f.name : `fields in ${f.file_path}`) as string, file: f.file_path as string, version: f.version as number, code: f.code_text as string,
          docStatus: f.doc_status as string, explanation: f.explanation as string | null, document: f.doc_job ? { job: f.doc_job as number, title: f.doc_title as string } : null, uses: pick(uses), usedBy: pick(usedBy), triedBefore: tried.map((t) => t.note as string),
          lineage: versions.map((v, i) => ({
            version: v.version as number, at: (v.created_at as Date).toISOString(), job: v.job_id as number | null, title: ((v.doc_title || v.task) ?? null) as string | null, changes: versions[i + 1] ? difference(versions[i + 1]!.code_text as string, v.code_text as string) : null, why: v.why as string | null,
            scope: v.scope_version ? `Scope v${v.scope_version}, approved by ${v.decided_by}` : null,
            build: v.output_id ? `Build ${v.output_id}, try ${v.loop_number}` : null,
            proof: proof.filter((p) => p.output_id === v.output_id).map((p) => ({ run: p.id as number, name: (p.decided_by ? `${p.item_key}, checked by ${p.decided_by}` : p.test_name) as string, result: p.result as string })),
            document: v.doc_version ? `Document v${v.doc_version}, ${v.doc_status}` : null,
          })),
        };
      }),

    /** The current version and the one before it, or an older one by its number. Before is null when there is none. */
    versions: (projectId: number, name: string, file?: string, version?: number) =>
      tx(async (q) => {
        const f = await find(q, projectId, name, file);
        const all = await q("SELECT version, change_reason, created_at FROM function_versions WHERE function_id = $1 ORDER BY version DESC", [f.id]);
        const wanted = version ?? f.version - 1;
        const [before] = await q("SELECT version, code_text FROM function_versions WHERE function_id = $1 AND version = $2 AND version < $3", [f.id, wanted, f.version]);
        if (version && !before) throw new Error(`${f.name} has no older version ${version}. It is now at v${f.version}.`);
        const tried = await q("SELECT DISTINCT note, min(id) AS id FROM rejected_attempts WHERE function_id = $1 GROUP BY note ORDER BY 2", [f.id]);
        return {
          name: f.name as string, file: f.file_path as string, version: f.version as number, code: f.code_text as string,
          before: before ? { version: before.version as number, code: before.code_text as string } : null,
          reasons: all.map((v) => ({ version: v.version as number, at: v.created_at as Date, why: v.change_reason as string | null })),
          triedBefore: tried.map((t) => t.note as string),
        };
      }),

    /** Question 3: if I change this, what else is affected? */
    impact: (projectId: number, name: string, file?: string) =>
      tx(async (q) => {
        const f = await find(q, projectId, name, file);
        const affected = await callers(q, projectId, f.id);
        const direct = affected.filter((c) => c.steps === 1).map((c) => c.id);
        const code = new Map((direct.length ? await q(`SELECT function_id, code_text FROM function_versions WHERE replaced_at IS NULL AND function_id IN (${direct.map(Number).join()})`) : []).map((r) => [r.function_id, r.code_text as string]));
        return { id: f.id as number, name: f.name as string, functions: affected.map(({ id, ...c }) => ({ ...c, code: code.get(id) })), scopeItems: await itemsRunning(q, projectId, [f.id, ...affected.map((c) => c.id)]) };
      }),

    /** Everything a change to this can reach, by how many calls away it is. Tests come apart: they are run, not read. */
    reach: (projectId: number, name: string, file?: string) =>
      tx(async (q) => {
        const f = await find(q, projectId, name, file), { into } = await graph(q, projectId);
        const steps = new Map([[f.id as number, { step: 0, to: 0, by: "" }]]);
        for (const id of steps.keys()) for (const l of into.get(id) ?? []) if (!steps.has(l.id)) steps.set(l.id, { step: steps.get(id)!.step + 1, to: id, by: l.by });
        steps.delete(f.id as number);
        const about = await nodes(q, [f.id as number, ...steps.keys()]);
        return { ...about.get(f.id as number)!, reached: [...steps].map(([id, s]) => ({ ...about.get(id)!, step: s.step, by: s.by, calls: about.get(s.to)!.name })) };
      }),
    /** The shortest chain of calls from one to the other, or back. A name that several functions have stands for all of them. */
    path: (projectId: number, from: string, to: string) =>
      tx(async (q) => {
        const all = async (name: string) => {
          try { return [(await find(q, projectId, name)).id as number]; } catch (e) {
            const base = name.split("(")[0]!;
            const ids = (await q("SELECT id FROM functions WHERE project_id = $1 AND removed_at IS NULL AND kind = 'function' AND (split_part(name, '(', 1) = $2 OR ends_with(split_part(name, '(', 1), '.' || $2))", [projectId, base])).map((r) => r.id as number);
            if (!ids.length) throw e;
            return ids;
          }
        };
        const [a, b] = [await all(from), await all(to)], { out } = await graph(q, projectId);
        const way = (starts: number[], ends: number[]) => {
          const came = new Map<number, { id: number; by: string } | null>(starts.map((id) => [id, null]));
          for (const id of came.keys()) {
            if (ends.includes(id) && !(starts.includes(id) && ends.length > 1)) {
              const chain = [{ id, by: "" }];
              for (let c = came.get(id); c; c = came.get(c.id)) chain.unshift(c);
              return chain;
            }
            for (const l of out.get(id) ?? []) if (!came.has(l.id)) came.set(l.id, { id, by: l.by });
          }
        };
        const there = way(a, b), chain = there ?? way(b, a);
        if (!chain) return null;
        const about = await nodes(q, chain.map((c) => c.id));
        return { back: !there, chain: chain.map((c) => ({ ...about.get(c.id)!, by: c.by })) };
      }),

    /** Question 4: what did we try before, and why did it fail? */
    itemHistory: (projectId: number, itemKey: string) => tx((q) => history(q, projectId, { itemKey })),
    /**
     * All that is approved and still true, for a model that reads it in one go, in books it can hold. In the order it was approved, and what
     * was replaced since still takes its place, so new documents only change the last book and an old one never moves to another.
     */
    notes: (projectId: number) =>
      tx(async (q) => {
        const docs = await q("SELECT id, full_text, replaced_at FROM documents WHERE project_id = $1 AND status = 'approved' ORDER BY decided_at, id", [projectId]);
        const entries = await q(
          `SELECT f.id, f.name, f.file_path, e.document_id, e.explanation FROM ${CURRENT} ${LATEST_ENTRY}
           WHERE f.project_id = $1 AND f.removed_at IS NULL AND e.function_version_id = v.id AND d.status = 'approved' ORDER BY e.id`, [projectId]);
        const books: string[][] = [];
        const bookOf = new Map<number, number>();
        const of = Map.groupBy(entries, (e) => e.document_id as number);
        let size = Infinity;
        for (const d of docs) {
          const full = d.full_text as string;
          if (size + full.length > BOOK) size = books.push([]) * 0;
          size += full.length;
          const own = of.get(d.id as number) ?? [];
          for (const e of own) bookOf.set(e.id as number, books.length - 1);
          const text = [...(d.replaced_at ? [] : [full.split(/^## Functions$/m)[0]!.trim()]), ...own.map((e) => `### ${e.name} in ${e.file_path}\n${e.explanation}`)];
          if (text.length) books.at(-1)!.push(text.join("\n\n"));
        }
        return { count: entries.length, books: books.map((b) => b.join("\n\n")), bookOf };
      }),

    /** Every function with the first sentence of its note. A name that several files have gets its file with it: "save@policy.rs". */
    /** What these functions use and what uses them, one step away, with what each does. What half the project uses says nothing about a task, so it is left out. */
    near: (projectId: number, ids: number[]) =>
      tx(async (q) => {
        const links = await q(
          `WITH l AS (SELECT DISTINCT v.function_id AS a, k.called_function_id AS b FROM function_links k JOIN function_versions v ON v.id = k.caller_version_id AND v.replaced_at IS NULL WHERE k.project_id = $1 AND k.is_active),
           users AS (SELECT b AS id, count(*) AS n FROM l GROUP BY 1), own AS (SELECT unnest($2::INTEGER[]) AS id),
           pairs AS (SELECT a AS own, b AS id FROM l JOIN own ON own.id = a UNION SELECT b, a FROM l JOIN own ON own.id = b),
           best AS (SELECT own, id, coalesce(n, 0) AS n FROM pairs LEFT JOIN users USING (id) WHERE id NOT IN (SELECT id FROM own) AND coalesce(n, 0) <= $3 QUALIFY row_number() OVER (PARTITION BY own ORDER BY coalesce(n, 0), id) <= 10)
           SELECT id FROM best GROUP BY id ORDER BY count(*) DESC, min(n), id`, [projectId, listValue(ids), EVERYWHERE]);
        const rows = new Map((await indexRows(q, projectId)).map((r) => [r.id, r]));
        // A very short one says it best itself, and then nobody has to open it.
        const tiny = new Map((await q("SELECT function_id AS id, code_text AS code FROM function_versions WHERE replaced_at IS NULL AND length(code_text) < 200 AND function_id IN (SELECT unnest($1::INTEGER[]))", [listValue(links.map((l) => l.id as number))])).map((r) => [r.id as number, (r.code as string).replace(/\s+/g, " ")]));
        return links.map((l) => rows.get(l.id as number)).filter((r): r is IndexRow => !!r && !isTest(r.file) && !/^tests?\./.test(r.name)).map((r) => ({ ...r, code: tiny.get(r.id) })).filter((r) => r.says || r.code).slice(0, MOST_NEAR);
      }),


    /** The newest notes on these functions, in full. */
    notesOn: (ids: number[]) =>
      tx(async (q) => (ids.length ? await q(`SELECT f.id, e.explanation FROM ${CURRENT} ${LATEST_ENTRY} WHERE f.id IN (${ids.map(Number).join(", ")}) AND e.id IS NOT NULL ORDER BY f.id`) : []).map((r) => ({ mark: `fn_${r.id}`, text: r.explanation as string }))),

    /** All of a project on a few pages, for a model that says how it fits together: each file, the files it uses and what for, and what its functions do and call. The files with the most ties to others come first. */
    whole: (projectId: number, most = BOOK) =>
      tx(async (q) => {
        const fileOf = new Map((await q("SELECT id, name, kind, file_path FROM functions WHERE project_id = $1 AND removed_at IS NULL", [projectId])).map((r) => [r.id as number, r]));
        const files = Map.groupBy((await indexRows(q, projectId)).filter((r) => !isTest(r.file)), (r) => r.file);
        const uses = new Map<string, Map<string, Set<string>>>([...files.keys()].map((f) => [f, new Map()])), ties = new Map<string, number>();
        const { out } = await graph(q, projectId);
        for (const [a, called] of out) for (const { id } of called) {
          const from = fileOf.get(a)!.file_path as string, to = fileOf.get(id)!;
          if (from === to.file_path || !files.has(from) || !files.has(to.file_path)) continue;
          const names = uses.get(from)!.get(to.file_path) ?? new Set<string>();
          if (!names.size) for (const f of [from, to.file_path as string]) ties.set(f, (ties.get(f) ?? 0) + 1);
          uses.get(from)!.set(to.file_path, names.add(to.kind === "function" ? to.name : "its fields"));
        }
        const order = [...files.keys()].sort((a, b) => (ties.get(b) ?? 0) - (ties.get(a) ?? 0) || a.localeCompare(b));
        const some = (all: string[], n: number, between: string) => all.slice(0, n).join(between) + (all.length > n ? `${between}and ${all.length - n} more` : "");
        const calls = (id: number) => { const to = (out.get(id) ?? []).map((c) => fileOf.get(c.id)!).filter((c) => c.kind === "function").map((c) => c.name as string); return to.length ? ` Calls: ${some(to, 8, ", ")}` : ""; };
        const pages = (n: number) => order.map((f) => `### ${f}\nUses: ${[...uses.get(f)!].map(([to, names]) => `${to} (${some([...names], 4, ", ")})`).join("; ") || "no other file"}\n${some(files.get(f)!.map((r) => `- ${r.name}: ${r.says || "no note"}${calls(r.id)}`), n, "\n")}`);
        // First fewer functions of each file, and only then fewer files.
        const all = [Infinity, 12, 5].map(pages).find((p) => p.join("\n\n").length <= most) ?? pages(5);
        let size = 0;
        const fit = all.filter((p) => (size += p.length + 2) <= most);
        return `${fit.join("\n\n")}${fit.length < all.length ? `\n\nLeft out, because there wasn't room: ${all.length - fit.length} of ${all.length} files, those with the fewest ties to others.` : ""}`;
      }),

    /** Every file that was scanned. */
    /** The files these functions are in. */
    filesOf: (ids: number[]) => tx(async (q) => (await q("SELECT DISTINCT file_path FROM functions WHERE id IN (SELECT unnest($1::INTEGER[]))", [listValue(ids)])).map((r) => r.file_path as string)),
    files: (projectId: number) => tx(async (q) => (await q("SELECT DISTINCT file_path FROM functions WHERE project_id = $1 AND removed_at IS NULL", [projectId])).map((r) => r.file_path as string)),

    /** Everything in a file, by full path or filename. Two files with the same name both come back, with their paths. */
    inFile: (projectId: number, file: string) =>
      tx((q) =>
        q(
          `SELECT f.file_path, f.name, f.kind, v.version, ${DOC_STATUS} AS doc_status FROM ${CURRENT} ${LATEST_ENTRY}
           WHERE f.project_id = $1 AND f.removed_at IS NULL AND ${IN_FILE.replaceAll("$3", "$2")} ORDER BY f.file_path, f.id`,
          [projectId, file],
        ),
      ),

    /** "Possibly", because a call the scan can't see is missed. Nothing is ever deleted because of this. */
    possiblyUnused: (projectId: number) =>
      tx((q) =>
        q(
          `SELECT f.name, f.file_path FROM ${CURRENT} WHERE f.project_id = $1 AND f.kind = 'function' AND NOT f.is_entry_point AND f.removed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM function_links l JOIN function_versions cv ON cv.id = l.caller_version_id AND cv.replaced_at IS NULL
             JOIN functions c ON c.id = cv.function_id AND c.removed_at IS NULL
             WHERE l.called_function_id = f.id AND l.is_active AND c.id <> f.id) ORDER BY 2, 1`,
          [projectId],
        ),
      ),
  };
}

const EVERYWHERE = 20, MOST_NEAR = 24;
type IndexRow = Awaited<ReturnType<typeof indexRows>>[number];
async function indexRows(q: Query, projectId: number) {
  const rows = await q(
    `SELECT f.id, f.name, f.file_path AS file, e.explanation FROM ${CURRENT} ${LATEST_ENTRY}
     WHERE f.project_id = $1 AND f.removed_at IS NULL AND f.kind = 'function' ORDER BY f.file_path, f.id`, [projectId]);
  const files = Map.groupBy(rows, (r) => r.name as string);
  return rows.map((r) => ({
    id: r.id as number,
    name: new Set(files.get(r.name as string)!.map((o) => o.file)).size > 1 ? `${r.name}@${(r.file as string).split("/").at(-1)}` : (r.name as string), file: r.file as string,
    says: firstSentence(r.explanation as string | null),
  }));
}

/** Who calls whom now, both ways round. */
async function graph(q: Query, projectId: number) {
  const out = new Map<number, { id: number; by: string }[]>(), into: typeof out = new Map();
  const add = (map: typeof out, key: number, id: number, by: string) => { const l = map.get(key); if (l) l.push({ id, by }); else map.set(key, [{ id, by }]); };
  for (const l of await q(
    `SELECT v.function_id AS a, l.called_function_id AS b, min(l.found_by) AS by FROM function_links l
     JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL
     JOIN functions g ON g.id = l.called_function_id AND g.removed_at IS NULL WHERE l.project_id = $1 AND l.is_active AND a <> b GROUP BY 1, 2 ORDER BY 1, 2`, [projectId])) {
    add(out, l.a as number, l.b as number, l.by as string);
    add(into, l.b as number, l.a as number, l.by as string);
  }
  return { out, into };
}
async function nodes(q: Query, ids: number[]) {
  const rows = ids.length ? await q(`SELECT f.id, f.name, f.file_path AS file, f.kind, v.code_text AS code, e.explanation FROM ${CURRENT} ${LATEST_ENTRY} WHERE f.id IN (${ids.map(Number).join()})`) : [];
  return new Map(rows.map((r) => [r.id as number, {
    id: r.id as number, name: r.kind === "function" ? (r.name as string) : "outside functions", file: r.file as string, kind: r.kind as string, code: r.code as string, says: firstSentence(r.explanation as string | null),
  }]));
}
const firstSentence = (explanation: string | null) => (/^\*\*What:\*\* (.*)/m.exec(explanation ?? "")?.[1] ?? "").split(/(?<=[.!?])\s/)[0]!;

/** Everything that calls this, directly or through others. Each is visited once, so call loops end. */
async function callers(q: Query, projectId: number, functionId: number) {
  const links = await q(
    `SELECT DISTINCT v.function_id AS caller, l.called_function_id AS called, f.name, f.file_path, f.kind FROM function_links l
     JOIN function_versions v ON v.id = l.caller_version_id AND v.replaced_at IS NULL
     JOIN functions f ON f.id = v.function_id AND f.removed_at IS NULL WHERE l.project_id = $1 AND l.is_active ORDER BY f.name`,
    [projectId],
  );
  const found = new Map<number, { id: number; name: string; file: string; kind: string; steps: number }>();
  let edge = [functionId];
  for (let steps = 1; edge.length; steps++) {
    const next: number[] = [];
    for (const l of links)
      if (edge.includes(l.called) && l.caller !== functionId && !found.has(l.caller)) {
        found.set(l.caller, { id: l.caller, name: l.name, file: l.file_path, kind: l.kind, steps });
        next.push(l.caller);
      }
    edge = next;
  }
  return [...found.values()];
}

/** Scope items whose latest proof ran any of these functions, with where each item stands now. */
async function itemsRunning(q: Query, projectId: number, functionIds: number[]) {
  const status = await scopeStatus(q, projectId);
  const runs = new Set(
    (
      await q(
        `SELECT DISTINCT p.test_run_id AS id FROM (${PROVEN_CODE}) p JOIN function_versions v ON v.id = p.function_version_id
         WHERE v.function_id IN (${functionIds.map(Number).join()})`,
      )
    ).map((r) => r.id as number),
  );
  return status.filter((s) => s.proof.some((p) => runs.has(p.runId))).map((s) => ({ key: s.key, status: s.status, runs: s.proof.map((p) => p.runId) }));
}
