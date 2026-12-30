import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pluginDir } from "./plugin-dir.ts";

// Paseo bundles plugin packages, but its bundler cannot include DuckDB's native file, so load it at runtime.
export const { DuckDBInstance, DuckDBListValue, LIST, SQLNULL, blobValue, listValue } = createRequire(path.join(pluginDir, "package.json"))(
  "@duckdb/node-api",
) as typeof import("@duckdb/node-api");

// Before it was published this plugin was called harness. A database from then is used where it is.
const EARLIER = path.join(homedir(), ".local/share/harness/harness.duckdb");
export const DB_FILE = existsSync(EARLIER) ? EARLIER : path.join(homedir(), ".local/share/codeledger/codeledger.duckdb");
export const DATA_DIR = path.dirname(DB_FILE);
