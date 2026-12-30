import { execFile } from "node:child_process";
import { promisify } from "node:util";

const BILLED = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Returns why a run could bill per token, or null when Claude Code is signed in with a plan. */
export function billingProblem(env: NodeJS.ProcessEnv, status: Record<string, unknown>): string | null {
  const set = BILLED.filter((name) => env[name]);
  if (set.length) return `${set.join(", ")} is set, which would bill per token`;
  if (status.loggedIn !== true) return "Claude Code is not signed in";
  if (status.authMethod !== "claude.ai" || !status.subscriptionType)
    return `Claude Code is signed in with ${String(status.authMethod)}, not a Claude plan`;
  return null;
}

export async function checkPlan(): Promise<string> {
  const { stdout } = await promisify(execFile)("claude", ["auth", "status", "--json"], { timeout: 20_000 });
  const status = JSON.parse(stdout) as Record<string, unknown>;
  const problem = billingProblem(process.env, status);
  if (problem) throw new Error(problem);
  return `Signed in with a Claude ${String(status.subscriptionType)} plan`;
}
