import type { DuckDBType, DuckDBValue } from "@duckdb/node-api";
import { DuckDBInstance, DuckDBListValue, LIST, SQLNULL } from "./duckdb.ts";

// How this fits DuckDB (measured on 2.0.1 with real code; see docs/design.md):
// - 16 KB blocks: the default 256 KB wastes space on many small tables (17 MB down to 2 MB, same speed).
//   This is fixed when the file is first made.
// - Long text uses ZSTD: under half the size of the default compression.
// - Record tables have keys, because a broken link would make the proof worthless.
// - output_functions and test_run_functions have no keys. They grow by (builds x functions), and keys made
//   them 6x bigger and lookups about 4x slower. records.ts checks those links before writing them.
// - Only plain columns are ever updated. DuckDB rewrites the row for list or key columns, and then refuses
//   the update if another table points at it.
// - Ids come from one sequence, so a higher id always means "recorded later", in every table.
const common = `
  id INTEGER PRIMARY KEY DEFAULT nextval('ids'),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_run INTEGER REFERENCES agent_runs(id)`;
const LONG = "VARCHAR USING COMPRESSION zstd";

const SCHEMA = [
  `CREATE SEQUENCE ids`,
  // Named before the plugin was; renaming it would need a migration and change nothing.
  `CREATE TABLE harness_info (schema_version INTEGER NOT NULL)`,
  `INSERT INTO harness_info VALUES (1)`,
  `CREATE TABLE projects (
    id INTEGER PRIMARY KEY DEFAULT nextval('ids'), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    name VARCHAR NOT NULL, folder VARCHAR NOT NULL UNIQUE, language VARCHAR NOT NULL, last_opened_at TIMESTAMPTZ)`,
  `CREATE TABLE agent_runs (
    id INTEGER PRIMARY KEY DEFAULT nextval('ids'), project_id INTEGER NOT NULL REFERENCES projects(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), parent_run_id INTEGER REFERENCES agent_runs(id),
    agent VARCHAR NOT NULL, model VARCHAR, task VARCHAR NOT NULL,
    result_type VARCHAR CHECK (result_type IN ('research', 'code', 'test', 'review')),
    result VARCHAR, sources VARCHAR, problems VARCHAR, used_by_parent BOOLEAN, used_reason VARCHAR,
    tokens_in BIGINT NOT NULL DEFAULT 0, tokens_out BIGINT NOT NULL DEFAULT 0,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(), ended_at TIMESTAMPTZ,
    status VARCHAR NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'paused', 'finished', 'stopped')))`,
  `CREATE TABLE scopes (${common},
    version INTEGER NOT NULL, goal VARCHAR NOT NULL, out_of_scope VARCHAR NOT NULL,
    status VARCHAR NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'rejected')),
    decided_by VARCHAR, decided_at TIMESTAMPTZ, decision_note VARCHAR, replaced_at TIMESTAMPTZ)`,
  `CREATE TABLE scope_items (${common},
    scope_id INTEGER NOT NULL REFERENCES scopes(id), item_key VARCHAR NOT NULL, description VARCHAR NOT NULL,
    how_checked VARCHAR NOT NULL, pass_condition VARCHAR NOT NULL)`,
  `CREATE TABLE outputs (${common},
    scope_id INTEGER NOT NULL REFERENCES scopes(id), loop_number INTEGER NOT NULL, location VARCHAR NOT NULL,
    fingerprint VARCHAR NOT NULL, what_changed VARCHAR NOT NULL, why VARCHAR NOT NULL, known_gaps VARCHAR NOT NULL)`,
  `CREATE TABLE functions (${common},
    name VARCHAR NOT NULL, file_path VARCHAR NOT NULL,
    kind VARCHAR NOT NULL CHECK (kind IN ('function', 'rest of file')),
    is_entry_point BOOLEAN NOT NULL, last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), removed_at TIMESTAMPTZ)`,
  `CREATE TABLE function_versions (${common},
    function_id INTEGER NOT NULL REFERENCES functions(id), version INTEGER NOT NULL, code_text ${LONG} NOT NULL,
    fingerprint VARCHAR NOT NULL, change_reason VARCHAR, replaced_at TIMESTAMPTZ)`,
  `CREATE TABLE output_functions (output_id INTEGER NOT NULL, function_version_id INTEGER NOT NULL)`,
  `CREATE TABLE function_links (${common},
    caller_version_id INTEGER NOT NULL REFERENCES function_versions(id),
    called_function_id INTEGER NOT NULL REFERENCES functions(id), found_by VARCHAR NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    is_active BOOLEAN NOT NULL DEFAULT true)`,
  `CREATE TABLE tests (${common},
    name VARCHAR NOT NULL, version INTEGER NOT NULL, code_text ${LONG} NOT NULL, fingerprint VARCHAR NOT NULL,
    replaced_at TIMESTAMPTZ)`,
  `CREATE TABLE test_data (${common},
    name VARCHAR NOT NULL, version INTEGER NOT NULL, location VARCHAR NOT NULL, fingerprint VARCHAR NOT NULL,
    size_bytes BIGINT NOT NULL, content BLOB, replaced_at TIMESTAMPTZ)`,
  `CREATE TABLE test_runs (${common},
    output_id INTEGER NOT NULL REFERENCES outputs(id), scope_item_id INTEGER NOT NULL REFERENCES scope_items(id),
    test_id INTEGER REFERENCES tests(id), test_data_id INTEGER REFERENCES test_data(id),
    result VARCHAR NOT NULL CHECK (result IN ('passed', 'failed', 'could not check')),
    error VARCHAR, decided_by VARCHAR)`,
  `CREATE TABLE test_run_functions (test_run_id INTEGER NOT NULL, function_version_id INTEGER NOT NULL)`,
  `CREATE TABLE documents (${common},
    output_id INTEGER NOT NULL REFERENCES outputs(id), version INTEGER NOT NULL, full_text ${LONG} NOT NULL,
    split_key VARCHAR NOT NULL,
    status VARCHAR NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'rejected')),
    decided_by VARCHAR, decided_at TIMESTAMPTZ, decision_note VARCHAR, replaced_at TIMESTAMPTZ)`,
  `CREATE TABLE doc_entries (${common},
    document_id INTEGER NOT NULL REFERENCES documents(id),
    function_version_id INTEGER NOT NULL REFERENCES function_versions(id),
    explanation VARCHAR NOT NULL, entry_type VARCHAR NOT NULL, tags VARCHAR[] NOT NULL)`,
  `CREATE TABLE rejected_attempts (${common},
    document_id INTEGER NOT NULL REFERENCES documents(id), function_id INTEGER NOT NULL REFERENCES functions(id),
    note VARCHAR NOT NULL)`,
];

// Version 2: where each job stands, so that it can go on after a restart. The proof itself is in the tables above.
const JOBS = `CREATE TABLE jobs (
    id INTEGER PRIMARY KEY DEFAULT nextval('ids'), project_id INTEGER NOT NULL REFERENCES projects(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), run_id INTEGER NOT NULL REFERENCES agent_runs(id),
    agent_id VARCHAR, model VARCHAR NOT NULL, stage VARCHAR NOT NULL, paused_stage VARCHAR, note VARCHAR NOT NULL DEFAULT '',
    scope_id INTEGER, output_id INTEGER, document_id INTEGER, split_key VARCHAR, plan VARCHAR)`;

// Version 3: what a test consists of, so that an old one can be put back, and the runs that prove nothing about a finished
// build by themselves: a new test on the code before the build, and an old test on the new code.
const PROOF = [
  `CREATE TABLE test_parts (test_id INTEGER PRIMARY KEY REFERENCES tests(id), parts ${LONG} NOT NULL)`,
  `CREATE TABLE side_runs (${common},
    kind VARCHAR NOT NULL CHECK (kind IN ('before the build', 'old test')),
    output_id INTEGER REFERENCES outputs(id), scope_item_id INTEGER NOT NULL REFERENCES scope_items(id), test_id INTEGER NOT NULL REFERENCES tests(id),
    result VARCHAR NOT NULL CHECK (result IN ('passed', 'failed', 'could not check')), error VARCHAR, guard_reason VARCHAR)`,
  // Which of Paseo's subagents a run is.
  `CREATE TABLE subagents (run_id INTEGER PRIMARY KEY REFERENCES agent_runs(id), paseo_id VARCHAR NOT NULL)`,
];

// Version 4: a job either builds something, or only explains code that is there already.
const KIND = "ALTER TABLE jobs ADD COLUMN kind VARCHAR DEFAULT 'build'";

// Version 5: jobs that explain can follow each other. All of them carry the number of the first, how many are still to come, and the folder.
const BATCH = ["ALTER TABLE jobs ADD COLUMN batch INTEGER", "ALTER TABLE jobs ADD COLUMN more INTEGER DEFAULT 0", "ALTER TABLE jobs ADD COLUMN path VARCHAR"];

// Version 6: a full pass explains everything again, also what has a note, and ends with how it all fits together.
const FULL = "ALTER TABLE jobs ADD COLUMN full_pass BOOLEAN DEFAULT false";

// Version 7: the commands a job's agent asked to run, and those a person approved. Nothing else is run.
const COMMANDS = ["ALTER TABLE jobs ADD COLUMN asked VARCHAR", "ALTER TABLE jobs ADD COLUMN allowed VARCHAR"];

export type Row = Record<string, any>;
export type Query = (sql: string, values?: unknown[]) => Promise<Row[]>;

export async function openDb(file: string) {
  const instance = await DuckDBInstance.create(file, { default_block_size: "16384" });
  const connection = await instance.connect();
  const q: Query = async (sql, values = []) => {
    const given = values.map((v) => (v === undefined ? null : v)) as DuckDBValue[];
    // DuckDB can't tell what an empty list is a list of, and refuses it.
    const types = given.map((v) => (v instanceof DuckDBListValue && !v.items.length ? LIST(SQLNULL) : undefined));
    return (await connection.runAndReadAll(sql, given, types as DuckDBType[])).getRowObjectsJS() as Row[];
  };

  // One connection, one job at a time: every read and write waits its turn, so a failed
  // write can never undo someone else's and nobody sees half a change.
  let last: Promise<unknown> = Promise.resolve();
  function tx<T>(work: (q: Query) => Promise<T>): Promise<T> {
    const turn = last.then(async () => {
      await q("BEGIN");
      try {
        const value = await work(q);
        await q("COMMIT");
        return value;
      } catch (error) {
        await q("ROLLBACK").catch(() => {}); // DuckDB may have ended it already
        throw error;
      }
    });
    last = turn.catch(() => {});
    return turn;
  }

  await tx(async (q) => {
    const [found] = await q("SELECT 1 FROM duckdb_tables() WHERE table_name = 'harness_info'");
    if (!found) for (const statement of SCHEMA) await q(statement);
    const [info] = await q("SELECT schema_version AS v FROM harness_info");
    if (![1, 2, 3, 4, 5, 6, 7].includes(info?.v)) throw new Error(`This database is version ${info?.v}; this plugin only knows versions 1 to 7`);
    if (info!.v < 2) await q(JOBS);
    if (info!.v < 3) for (const statement of PROOF) await q(statement);
    if (info!.v < 4) await q(KIND);
    if (info!.v < 5) for (const statement of BATCH) await q(statement);
    if (info!.v < 6) await q(FULL);
    if (info!.v < 7) {
      for (const statement of COMMANDS) await q(statement);
      await q("UPDATE harness_info SET schema_version = 7");
    }
  });

  return {
    tx,
    /** Waits for the current job, then writes everything into the main file. */
    async close() {
      await last;
      connection.closeSync();
      instance.closeSync();
    },
  };
}
export type Db = Awaited<ReturnType<typeof openDb>>;
