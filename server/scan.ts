import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DATA_DIR } from "./duckdb.ts";
import { pluginDir } from "./plugin-dir.ts";
import type { Link, Piece } from "./records.ts";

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

export type Scan = { pieces: Piece[]; links: Link[]; languages: string[]; notes: string[]; /** How it was made sure that the code is sound, or "" if nothing could tell. */ checkedBy: string };

/** Reads the project's code. With `check`, throws when it doesn't compile, as far as its languages have a way to tell. */
export async function scanCode(folder: string, check = false): Promise<Scan> {
  if (existsSync(path.join(folder, "ProjectSettings/ProjectVersion.txt"))) return scanUnity(folder);
  const { stdout } = await run(process.execPath, ["--max-old-space-size=4096", path.join(pluginDir, "scanner/files.mjs"), folder], {
    cwd: pluginDir, maxBuffer: 1024 ** 3, timeout: 10 * 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  }).catch((e) => { throw new Error(e.stderr?.trim().split("\n").slice(0, 5).join("\n") || e.message); });
  const found = JSON.parse(stdout) as { pieces: Piece[]; links: [number, number, string][]; languages: string[]; notes: string[]; broken: string[]; byName: number };
  const checkedBy = check ? await compile(folder, found.broken) : "";
  return {
    pieces: found.pieces, languages: found.languages, checkedBy,
    links: found.links.map(([a, b, by]) => ({ caller: found.pieces[a]!, called: found.pieces[b]!, by })),
    notes: [...found.notes, ...(found.byName ? [`Links in ${found.byName} files are matched by name, so some may be missing or wrong`] : [])],
  };
}

const near = async (folder: string, name: string) =>
  existsSync(path.join(folder, name)) ? [folder]
  : (await readdir(folder, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== "node_modules" && existsSync(path.join(folder, e.name, name))).map((e) => path.join(folder, e.name));

/** The language's own compiler, where the project has one set up. Elsewhere the files that looked wrong are read again by their own language. */
async function compile(folder: string, broken: string[]) {
  const by: string[] = [];
  const say = async (name: string, program: string, args: string[], cwd: string) => {
    try {
      await run(program, args, { cwd, maxBuffer: 1024 ** 3, timeout: 15 * 60_000 });
      if (!by.includes(name)) by.push(name);
    } catch (e: any) {
      if (e.code === "ENOENT") return; // not installed, so it can't tell
      throw new Error(`The code does not compile (${name}):\n${`${e.stdout ?? ""}${e.stderr ?? ""}`.trim().slice(0, 4000) || e.message}`);
    }
  };
  for (const dir of await near(folder, "Cargo.toml")) await say("cargo check", "cargo", ["check", "--quiet", "--message-format", "short"], dir);
  for (const dir of await near(folder, "tsconfig.json")) if (existsSync(path.join(dir, "node_modules/.bin/tsc"))) await say("tsc", path.join(dir, "node_modules/.bin/tsc"), ["--noEmit", "-p", "."], dir);
  for (const dir of await near(folder, "go.mod")) await say("go build", "go", ["build", "./..."], dir);
  const reads: Record<string, [string, string[]]> = {
    py: ["python3", ["-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1])"]], sh: ["bash", ["-n"]], js: [process.execPath, ["--check"]], mjs: [process.execPath, ["--check"]],
    php: ["php", ["-l"]], rb: ["ruby", ["-c"]],
  };
  for (const file of broken) {
    const r = reads[path.extname(file).slice(1)];
    if (r) await say(`${r[0] === process.execPath ? "node" : r[0]} syntax`, r[0], [...r[1], path.join(folder, file)], folder);
  }
  return by.join(", ");
}

/** Unity projects are read with the compiler and the settings Unity itself uses. That compiles them, so broken code always throws. */
async function scanUnity(folder: string): Promise<Scan> {
  const unity = await unityOf(folder);
  const dll = await scannerFor(unity);
  const { stdout } = await run(path.join(unity, "NetCoreRuntime/dotnet"), [dll, path.join(unity, "DotNetSdkRoslyn"), folder], {
    maxBuffer: 1024 ** 3, timeout: 5 * 60_000,
  }).catch((e) => { throw new Error(e.stderr?.trim() || e.message); });
  const found = JSON.parse(stdout) as { pieces: Piece[]; links: [number, number][] };
  return { pieces: found.pieces, links: found.links.map(([a, b]) => ({ caller: found.pieces[a]!, called: found.pieces[b]!, by: "Roslyn" })), languages: ["C#"], notes: [], checkedBy: "Unity's compiler" };
}
