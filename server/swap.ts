import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Parts } from "./records.ts";

// Puts an old test back into the project for one run, and the new one again afterwards. What was there is written to
// a note outside the project first, so that a crash in between can be undone at the next start.
type Note = { folder: string; files: { file: string; now: string; old: string }[] };

/** The files as they are with the old test in them. Throws when a part can't be placed for certain. */
export async function withOldTest(folder: string, now: Parts, old: Parts, into = new Map<string, { now: string; old: string }>()) {
  for (const was of old.sources) {
    const is = now.sources.find((s) => s.source === was.source);
    if (is?.code.join("\n") === was.code.join("\n")) continue;
    if (!is || is.file !== was.file) throw new Error(`${was.source} is no longer where the old test had it`);
    const at = path.resolve(folder, was.file);
    const entry = into.get(at) ?? { now: await readFile(at, "utf8"), old: "" };
    let text = entry.old || entry.now;
    if (was.whole) text = was.code[0]!;
    else {
      if (is.code.length !== was.code.length) throw new Error(`${was.source} has a different number of versions with the same name`);
      for (const [i, code] of was.code.entries()) {
        const pieces = text.split(is.code[i]!);
        if (pieces.length !== 2) throw new Error(`${was.source} can't be found exactly once in ${was.file}`);
        text = pieces.join(code);
      }
    }
    into.set(at, { ...entry, old: text });
  }
  return into;
}

export async function swapIn(dir: string, name: string, folder: string, changes: Map<string, { now: string; old: string }>) {
  const note = path.join(dir, `${name}.json`);
  const files = [...changes].map(([file, c]) => ({ file, ...c }));
  await mkdir(dir, { recursive: true });
  if (existsSync(note)) throw new Error("An earlier swap hasn't been undone");
  await writeFile(`${note}.part`, JSON.stringify({ folder, files } satisfies Note));
  await rename(`${note}.part`, note);
  for (const f of files) await writeFile(f.file, f.old);
  return () => putBack(note);
}

async function putBack(note: string) {
  const { files } = JSON.parse(await readFile(note, "utf8")) as Note;
  const lost: string[] = [];
  for (const f of files) {
    const text = await readFile(f.file, "utf8").catch(() => null);
    if (text === f.now) continue;
    // Somebody edited it meanwhile: their text stays, and the note keeps ours.
    if (text !== f.old) lost.push(f.file);
    else await writeFile(f.file, f.now);
  }
  if (lost.length) {
    const kept = note.replace(/json$/, `${Date.now()}.kept`);
    await rename(note, kept);
    throw new Error(`${lost.join(", ")} was edited while an old test was in it, so I left it alone. The text from before is in ${kept}`);
  }
  await rm(note);
}

/** Undoes what a crash left behind. */
export async function putAllBack(dir: string) {
  if (!existsSync(dir)) return;
  for (const f of await readdir(dir)) if (f.endsWith(".json")) await putBack(path.join(dir, f)).catch((e) => console.error("[swap]", e));
}
