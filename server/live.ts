import path from "node:path";
import type { LiveStep } from "../shared/job";
import { difference } from "./lookup.ts";

/** A step of an agent, as Paseo keeps it. Only what is used here. */
export type Item = {
  type: string; text?: string; name?: string; callId?: string; status?: string; mcp?: { tool: string };
  detail?: { type: string; filePath?: string; content?: string; oldString?: string; newString?: string; unifiedDiff?: string; command?: string; query?: string; input?: unknown; output?: unknown };
};
const HANDS_IN: Record<string, string> = {
  ledger_submit_scope: "the scope", ledger_submit_tests: "the tests", ledger_submit_build: "the build", ledger_submit_document: "the document", ledger_report_subagent: "a subagent's report",
};
const words = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" ? Object.values(v).map(words).join("\n") : "");

/** What the agent looks up, reads and changes, newest first. What it says stands in the chat already. */
export function liveSteps(items: Item[], folder: string): LiveStep[] {
  const inside = (file = "") => (file.startsWith(folder + path.sep) ? path.relative(folder, file) : file);
  const steps = items.flatMap((i, n): LiveStep[] => {
    const d = i.detail;
    if (i.type !== "tool_call" || !d) return [];
    const step = (did: LiveStep["did"], what: string, more: Partial<LiveStep> = {}): LiveStep[] => [{ id: i.callId ?? String(n), did, what, state: i.status ?? "completed", file: null, diff: null, functions: [], ...more }];
    const tool = (i.mcp?.tool ?? /^mcp__paseo__((?:ledger|harness)_\w+)$/.exec(i.name ?? "")?.[1])?.replace(/^harness_/, "ledger_"); // its earlier name, in older chats
    if (tool === "ledger_code") {
      const { question = "", name = "" } = (d.input ?? {}) as { question?: string; name?: string };
      const found = [...words(d.output).matchAll(/([\p{L}_][\p{L}\p{N}_.]*)(?:\([^()\n]*\))? \(fn_(\d+)\)/gu)].map((m) => ({ id: Number(m[2]), name: m[1]!, says: "" }));
      return step("looked up", `${question}: ${name}`, { functions: [...new Map(found.map((f) => [f.id, f])).values()].slice(0, 8) });
    }
    if (tool && HANDS_IN[tool]) return step("handed in", HANDS_IN[tool]);
    if (tool === "ledger_compile") return step("ran", "a check that it compiles");
    if (d.type === "read") return step("read", inside(d.filePath), { file: inside(d.filePath) });
    if (d.type === "edit") return step("changed", inside(d.filePath), { file: inside(d.filePath), diff: d.oldString === undefined && d.newString === undefined ? (d.unifiedDiff ?? null) : difference(d.oldString ?? "", d.newString ?? "") });
    if (d.type === "write") return step("changed", inside(d.filePath), { file: inside(d.filePath), diff: (d.content ?? "").split("\n").map((l) => `+ ${l}`).join("\n") });
    if (d.type === "search") return step("searched for", d.query ?? "");
    if (d.type === "shell") return step("ran", d.command ?? "");
    return [];
  });
  return steps.reverse();
}
