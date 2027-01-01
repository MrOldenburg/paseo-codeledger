import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DATA_DIR } from "./duckdb.ts";
import { pluginDir } from "./plugin-dir.ts";
import type { Link, Piece } from "./records.ts";
import { withoutKeys, wrap } from "./sandbox.ts";

const run = promisify(execFile);
const RUNTIME = "NetCoreRuntime/shared/Microsoft.NETCore.App";

/** The Unity version the project asks for, with the compiler that comes inside it. */
async function unityOf(folder: string) {
  const text = await readFile(path.join(folder, "ProjectSettings/ProjectVersion.txt"), "utf8");
  const version = /m_EditorVersion: (\S+)/.exec(text)?.[1];
  if (!version) throw new Error("ProjectVersion.txt doesn't name a Unity version");
  const data = ["Unity", "Unity/Hub/Editor"].map((p) => path.join(homedir(), p, version, "Editor/Data")).find((p) => existsSync(p));
  if (!data) throw new Error(`Unity ${version} isn't installed in ~/Unity or ~/Unity/Hub/Editor`);
  return data;
}

/** Compiles scanner/Scanner.cs once for each version of it. Takes about a second. */
async function scannerFor(unity: string) {
  const source = path.join(pluginDir, "scanner/Scanner.cs");
  const key = createHash("sha256").update(await readFile(source)).update(unity).digest("hex").slice(0, 16);
  const dll = path.join(DATA_DIR, "scanner", key, "Scanner.dll");
  if (existsSync(dll)) return dll;
  const [version] = await readdir(path.join(unity, RUNTIME));
  const runtime = path.join(unity, RUNTIME, version!);
  const dlls = (await readdir(runtime)).filter((f) => /^(System\..*|mscorlib|netstandard|Microsoft\.CSharp)\.dll$/.test(f) && !f.includes("Native"));
  const roslyn = path.join(unity, "DotNetSdkRoslyn");
  const refs = [...dlls.map((f) => path.join(runtime, f)), path.join(roslyn, "Microsoft.CodeAnalysis.dll"), path.join(roslyn, "Microsoft.CodeAnalysis.CSharp.dll")];
  // Made beside its final place and then moved, so a half-made scanner is never used.
  const temp = `${path.dirname(dll)}.${process.pid}`;
  await mkdir(temp, { recursive: true });
  try {
    await writeFile(path.join(temp, "refs.rsp"), refs.map((r) => `-r:"${r}"`).join("\n"));
    await writeFile(path.join(temp, "Scanner.runtimeconfig.json"), await readFile(path.join(roslyn, "csc.runtimeconfig.json")));
    await run(path.join(unity, "NetCoreRuntime/dotnet"), [
      path.join(roslyn, "csc.dll"), "-nologo", "-optimize", `-out:${path.join(temp, "Scanner.dll")}`, `@${path.join(temp, "refs.rsp")}`, source,
    ]).catch((e) => { throw new Error(`The scanner didn't compile: ${e.stdout || e.message}`); });
    await rm(path.dirname(dll), { recursive: true, force: true });
    await rename(temp, path.dirname(dll));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return dll;
}

export type Scan = { pieces: Piece[]; links: Link[]; languages: string[]; notes: string[] };

/** Reads the project's code. Only with a person's yes does it use the tool for Rust, which runs the project's build scripts. */
export async function scanCode(folder: string, mayRun = false): Promise<Scan> {
  if (existsSync(path.join(folder, "ProjectSettings/ProjectVersion.txt"))) return scanUnity(folder);
  const { stdout } = await run(process.execPath, ["--max-old-space-size=4096", path.join(pluginDir, "scanner/files.mjs"), folder, JSON.stringify({ wrap: mayRun ? wrap(folder) : [], rust: mayRun })], {
    cwd: pluginDir, maxBuffer: 1024 ** 3, timeout: 10 * 60_000, env: { ...withoutKeys(), ELECTRON_RUN_AS_NODE: "1" },
  }).catch((e) => { throw new Error(e.stderr?.trim().split("\n").slice(0, 5).join("\n") || e.message); });
  const found = JSON.parse(stdout) as { pieces: Piece[]; links: [number, number, string][]; languages: string[]; notes: string[]; byName: number };
  return {
    pieces: found.pieces, languages: found.languages,
    links: found.links.map(([a, b, by]) => ({ caller: found.pieces[a]!, called: found.pieces[b]!, by })),
    notes: [...found.notes, ...(found.byName ? [`Links in ${found.byName} files are matched by name, so some may be missing or wrong`] : [])],
  };
}

/** Whether reading it with a yes would run its build scripts. Looks as deep as the scanner does. */
export const runsOnScan = async (folder: string, depth = 0): Promise<boolean> => {
  if (existsSync(path.join(folder, "Cargo.toml"))) return true;
  if (depth === 2) return false;
  for (const e of await readdir(folder, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && (await runsOnScan(path.join(folder, e.name), depth + 1).catch(() => false))) return true;
  return false;
};

/** The projects whose build scripts a person let run. Asked at each scan, because code can come to a project later. */
export function createTrust(file = path.join(DATA_DIR, "may-run.json")) {
  const read = (): string[] => { try { return JSON.parse(readFileSync(file, "utf8")) as string[]; } catch { return []; } };
  return {
    known: () => existsSync(file),
    has: (folder: string) => read().includes(folder),
    set(folders: string[]) { writeFileSync(file, JSON.stringify([...new Set(folders)])); },
    add(folder: string) { if (!read().includes(folder)) this.set([...read(), folder]); },
    remove(folder: string) { if (read().includes(folder)) this.set(read().filter((f) => f !== folder)); },
  };
}

/** Unity projects are read with the compiler and the settings Unity itself uses. That compiles them, so broken code always throws. */
async function scanUnity(folder: string): Promise<Scan> {
  const unity = await unityOf(folder);
  const dll = await scannerFor(unity);
  const { stdout } = await run(path.join(unity, "NetCoreRuntime/dotnet"), [dll, path.join(unity, "DotNetSdkRoslyn"), folder], {
    maxBuffer: 1024 ** 3, timeout: 5 * 60_000,
  }).catch((e) => { throw new Error(e.stderr?.trim() || e.message); });
  const found = JSON.parse(stdout) as { pieces: Piece[]; links: [number, number][] };
  return { pieces: found.pieces, links: found.links.map(([a, b]) => ({ caller: found.pieces[a]!, called: found.pieces[b]!, by: "Roslyn" })), languages: ["C#"], notes: [] };
}
