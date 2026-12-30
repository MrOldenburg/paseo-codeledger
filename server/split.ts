import { randomBytes } from "node:crypto";

export const ENTRY_TYPES = ["feature", "fix", "data", "screen", "connection", "helper"] as const;
export type Entry = { functionId: string; type: string; tags: string[]; text: string };

/** A key that appears nowhere in the given text (project code, old documents, the scope). */
export function newSplitKey(existing: string[], make = () => randomBytes(8).toString("hex")): string {
  for (let i = 0; i < 10; i++) {
    const key = make();
    if (!existing.some((text) => text.toLowerCase().includes(key))) return key;
  }
  throw new Error("Could not make a split key that is not already in the project");
}

// Documents from before the plugin was published have HARNESS-SPLIT in their marks, so both are read.
export const startMark = (key: string, functionId: string, type: string, tags: string[]) =>
  `[[LEDGER-SPLIT ${key} START function=${functionId} type=${type} tags=${tags.join(",")}]]`;
export const endMark = (key: string, functionId: string) => `[[LEDGER-SPLIT ${key} END function=${functionId}]]`;

export const triedMark = (key: string, functionIds: string[]) => `[[LEDGER-SPLIT ${key} TRIED function=${functionIds.join(",")}]]`;

export const HEADINGS = ["What it does", "How it works", "Functions", "Tried and rejected", "Known limits"];
type Block = { functionIds: string[]; type: string | null; tags: string[]; lines: string[]; at: number };

/**
 * Cuts the document at its marks. Any problem refuses the whole document; nothing is guessed.
 * required: must have one entry each. inBuild: may have one. inProject: may be named by a rejected attempt.
 */
export function splitDocument(
  markdown: string,
  key: string,
  functions: { required: string[]; inBuild: string[]; inProject: string[] },
) {
  const mark = (rest: string) => new RegExp(`^\\[\\[(?:LEDGER|HARNESS)-SPLIT ${key} ${rest}\\]\\]$`);
  const start = mark(`START function=([\\w-]+) type=(${ENTRY_TYPES.join("|")}) tags=([a-z0-9-]+(?:,[a-z0-9-]+)*)`);
  const tried = mark("TRIED function=([\\w-]+(?:,[\\w-]+)*)");
  const end = mark("END function=([\\w-]+(?:,[\\w-]+)*)");
  const errors: string[] = [];
  const entries: Entry[] = [];
  const attempts: { functionIds: string[]; text: string }[] = [];
  const page: string[] = [];
  const outside: string[] = []; // text that is in no block
  let open: Block | null = null;

  markdown.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (!line.toLowerCase().includes(key)) {
      page.push(raw);
      (open?.lines ?? outside).push(raw);
      return;
    }
    // The key is only ever valid in a perfect mark, so a damaged one is an error and never plain text.
    const s = start.exec(line);
    const t = tried.exec(line);
    const e = end.exec(line);
    if (s || t) {
      const ids = (s ?? t)![1]!;
      if (open) errors.push(`Line ${i + 1}: ${ids} starts before ${open.functionIds} (line ${open.at}) has ended`);
      open = { functionIds: [...new Set(ids.split(","))], type: s?.[2] ?? null, tags: s?.[3]!.split(",") ?? [], lines: [], at: i + 1 };
    } else if (e) {
      if (open?.functionIds.join() !== e[1]) errors.push(`Line ${i + 1}: END for ${e[1]} does not match an open START or TRIED`);
      else {
        const { functionIds, type, tags, lines } = open!;
        const text = lines.join("\n");
        for (const part of type ? ["What", "Why", "Watch out"] : ["Tried", "Why rejected"])
          if (!new RegExp(`^\\*\\*${part}:\\*\\*\\s*(?!\\*\\*)\\S`, "m").test(text)) errors.push(`${functionIds}: missing "${part}"`);
        if (type) entries.push({ functionId: functionIds[0]!, type, tags, text });
        else attempts.push({ functionIds, text });
      }
      open = null;
    } else errors.push(`Line ${i + 1}: contains the split key but is not a valid mark`);
  });

  const unclosed = open as Block | null;
  if (unclosed) errors.push(`Line ${unclosed.at}: ${unclosed.functionIds} has no END`);
  for (const id of new Set([...functions.required, ...entries.map((e) => e.functionId)])) {
    const n = entries.filter((entry) => entry.functionId === id).length;
    if (n !== 1) errors.push(`${id}: needs exactly one entry, found ${n}`);
    if (!functions.inBuild.includes(id)) errors.push(`${id}: not a function in this build`);
  }
  for (const id of attempts.flatMap((a) => a.functionIds))
    if (!functions.inProject.includes(id)) errors.push(`${id}: a rejected attempt names a function this project doesn't have`);

  const lines = outside.map((l) => l.trimEnd());
  for (const h of HEADINGS)
    if (lines.filter((l) => l === `## ${h}`).length !== 1) errors.push(`Needs the heading "## ${h}" exactly once`);
  // Loose text here would be a rejected attempt linked to no function, so nobody could look it up.
  const from = lines.indexOf("## Tried and rejected");
  const rest = lines.slice(from + 1);
  const to = rest.findIndex((l) => l.startsWith("## "));
  const loose = rest.slice(0, to < 0 ? undefined : to).join(" ").trim();
  if (from >= 0 && !(attempts.length ? loose === "" : /^None\.?$/.test(loose)))
    errors.push('"Tried and rejected" must hold only TRIED blocks, or the single word None');

  return errors.length ? { ok: false as const, errors } : { ok: true as const, entries, attempts, page: page.join("\n") };
}
