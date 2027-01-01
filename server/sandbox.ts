import { spawnSync } from "node:child_process";
import path from "node:path";
import { pluginDir } from "./plugin-dir.ts";

const SCRIPT = path.join(pluginDir, "scanner/sandbox.py");
let can: boolean | undefined;
/** Whether what a project brings along is kept away from the rest of this computer. */
export const sandboxed = () => (can ??= process.env.CODELEDGER_SANDBOX !== "off" && process.platform === "linux" && spawnSync("python3", ["-I", SCRIPT, "/tmp", "true"], { timeout: 10_000 }).status === 0);

/** What stands before a program that runs a project's own code. */
export const wrap = (folder: string) => (sandboxed() ? ["python3", "-I", SCRIPT, folder] : []);

/** The environment without keys, and without the ways to Paseo, Claude and the desktop. */
export const withoutKeys = (env = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !/KEY|TOKEN|SECRET|PASS(WORD|WD|PHRASE)|CREDENTIAL|_AUTH|_PAT$|^(PASEO|CLAUDE|ANTHROPIC|OPENAI|AWS|AZURE|DBUS)_|^SSH_|DATABASE_URL|_DSN$/i.test(k)));
