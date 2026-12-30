import type { Records, SideRun } from "./records.ts";

type Page = Awaited<ReturnType<Records["documentPage"]>>;
type Results = Awaited<ReturnType<Records["buildResults"]>>;
const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|");

export type Block = { text: string; functionId: number | null; name: string; /** Functions the text names. */ mentions: { id: number; name: string }[] };

/** The document as the reader sees it: the agent's text without its marks, with the platform's own facts. Each function is a block of its own, so that it can be opened. */
export function buildPage(p: Page, r: Results, changedTests: { name: string; versions: number }[], sides: SideRun[], tokens: { in: number; out: number }): Block[] {
  const start = new RegExp(`^\\[\\[(?:LEDGER|HARNESS)-SPLIT ${p.key} START function=fn_(\\d+) type=(\\S+) tags=(\\S+)\\]\\]\\r?$`);
  const tried = new RegExp(`^\\[\\[(?:LEDGER|HARNESS)-SPLIT ${p.key} TRIED function=(\\S+)\\]\\]\\r?$`);
  const named = new Map(p.functions.map((f) => [f.mark, f]));
  const blocks: { lines: string[]; functionId: number | null; name: string }[] = [];
  const open = (lines: string[], functionId: number | null = null, name = "") => blocks.push({ lines, functionId, name });
  open([p.explains ? `> Written by ${p.model === "local" ? "the model on this PC" : (p.model ?? "an agent")} from reading the code. Nothing was changed or tested · document v${p.version} · ${p.status}` : `> Build ${p.outputId} · try ${p.tryNumber} · scope v${p.scopeVersion} · document v${p.version} · ${p.status}`, ""]);
  for (const line of p.text.split("\n")) {
    const s = start.exec(line);
    const t = tried.exec(line);
    if (s) {
      const f = named.get(`fn_${s[1]}`);
      open([`${f ? `${f.file} · v${f.version}${p.explains ? "" : " · changed in this build"}` : "Not changed in this build"} · ${s[2]} · ${s[3]}`, ""], Number(s[1]), f?.name ?? `fn_${s[1]}`);
    } else if (t) blocks.at(-1)!.lines.push(`> Concerns ${t[1]!.split(",").map((m) => named.get(m)?.name ?? m).join(", ")}`, "");
    else if (!line.includes(p.key)) blocks.at(-1)!.lines.push(line);
    else if (blocks.at(-1)!.functionId) open([]); // the END of a function
  }
  const before = (key: string) => sides.filter((s) => s.kind === "before the build" && s.key === key).map((s) => (s.guard ? `passed already, as a guard: ${s.guard}` : s.result === "failed" ? `failed, as it should: ${(s.error ?? "").replace(/\n?Exit code \d+$/, "").trim().split("\n").pop()!.slice(0, 160) || "no message"}` : s.result)).join("; ") || "not run";
  const old = sides.filter((s) => s.kind === "old test");
  if (p.explains) open(["## Lineage", "", `1. **Agent run ${p.runId}**, ${tokens.in} tokens in, ${tokens.out} out`, `2. **Document v${p.version}**, ${p.status}`]);
  else open([
    "## Proof", "",
    "| Item | Pass condition | Before the build | Result | Run | Checked by |", "|---|---|---|---|---|---|",
    ...r.items.map((i) => `| ${i.key} | ${cell(i.passCondition)} | ${cell(before(i.key))} | ${i.result} | ${i.runId ?? ""} | ${cell(i.checkedBy)} |`),
    // Changes before the build are no matter: the platform ran the last version of each before anything was built.
    "", sides.length ? `Tests changed after the build began: ${[...new Set(old.map((o) => o.name))].join(", ") || "none"}` : `Tests changed during the loop: ${changedTests.map((t) => `${t.name} (${t.versions} versions)`).join(", ") || "none"}`,
    ...old.map((o) => `\n- The earlier ${o.name} v${o.version} (${o.key}) on the finished code: **${o.result}**${o.result === "passed" ? "" : `. ${cell((o.error ?? "").slice(-300))}`}`),
    "", "## Lineage", "",
    `1. **Scope v${p.scopeVersion}**, approved by ${p.scopeBy}`,
    `2. **Agent run ${p.runId}**, ${tokens.in} tokens in, ${tokens.out} out`,
    `3. **Build ${p.outputId}**, try ${p.tryNumber}`,
    `4. **Test runs** ${r.items.flatMap((i) => (i.runId ? [`${i.runId} (${i.key})`] : [])).join(", ")}`,
    `5. **Functions** ${p.functions.map((f) => `${f.name} v${f.version}`).join(", ") || "none"}`,
    `6. **Document v${p.version}**, ${p.status}`,
  ]);
  // A heading of its own for each part, so that what is named stands under the part that names it.
  const parts = blocks.flatMap((b) => (b.functionId ? [b] : b.lines.join("\n").split(/^(?=## )/m).map((t) => ({ ...b, lines: [t] }))));
  return parts.map(({ lines, ...b }) => {
    const text = lines.join("\n").trim();
    return { ...b, text, mentions: text.startsWith("## Lineage") || text.startsWith("## Proof") ? [] : p.named.filter((f) => f.id !== b.functionId && new RegExp(`\`${f.name.replaceAll(".", "\\.")}(\\(|\`)`).test(text)) };
  }).filter((b) => b.text);
}
