import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { scanCode } from "./scan.ts";

const VERSION = "6000.3.10f1";
const unity = path.join(homedir(), "Unity", VERSION, "Editor/Data");

/** A very small Unity project: just what the scanner reads. */
async function project(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), "codeledger-scan-"));
  const net = path.join(unity, "NetStandard/ref/2.1.0/netstandard.dll");
  const engine = path.join(unity, "Managed/UnityEngine/UnityEngine.CoreModule.dll");
  assert.ok(existsSync(net) && existsSync(engine), "Unity's own dlls moved");
  const all: Record<string, string> = {
    "ProjectSettings/ProjectVersion.txt": `m_EditorVersion: ${VERSION}\n`,
    "Library/Bee/artifacts/1P.dag/Assembly-CSharp.rsp": `-langversion:9.0\n-r:"${net}"\n-r:"${engine}"\n`,
    "Library/Bee/artifacts/1E.dag/Assembly-CSharp-Editor.rsp": `-langversion:9.0\n-define:UNITY_EDITOR\n-r:"${net}"\n-r:"${engine}"\n`,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
  }
  return dir;
}

const GAME = `using UnityEngine;
public interface IHit { int Hit(int a); }
public class Sword : IHit {
  public const int Edge = 3;
  // how hard it lands
  public int Hit(int a) { return a * Edge; }
}
public class Fighter : MonoBehaviour {
  IHit arm = new Sword();
  int Power { get { return 2; } }
  void Update() { Swing(); Swing(1); SendMessage("Fall"); }
  void Swing() { arm.Hit(Power); }
  void Swing(int n) {
#if UNITY_EDITOR
    OnlyInEditor();
#else
    OnlyInGame();
#endif
  }
  void Fall() { }
  void OnlyInEditor() { }
  void OnlyInGame() { }
  void Forgotten() { }
}`;

test("a small Unity project is read the way Unity reads it", { skip: !existsSync(unity) && "Unity isn't installed" }, async () => {
  const dir = await project({ "Assets/Game.cs": GAME });
  try {
    const { pieces, links } = await scanCode(dir);
    const names = pieces.map((p) => p.name);
    assert.deepEqual(names.sort(), [
      "Fighter.Fall", "Fighter.Forgotten", "Fighter.OnlyInEditor", "Fighter.OnlyInGame", "Fighter.Power", "Fighter.Swing()", "Fighter.Swing(int)", "Fighter.Update", "Sword.Hit", "rest of file",
    ]);
    const has = (a: string, b: string) => links.some((l) => l.caller.name === a && l.called.name === b);
    assert.ok(has("Fighter.Update", "Fighter.Swing()") && has("Fighter.Update", "Fighter.Swing(int)"), "overloads");
    assert.ok(has("Fighter.Update", "Fighter.Fall"), "called by name in text");
    assert.ok(has("Fighter.Swing()", "Sword.Hit"), "called through an interface");
    assert.ok(has("Fighter.Swing()", "Fighter.Power") && has("Sword.Hit", "rest of file"), "properties and constants");
    assert.ok(has("Fighter.Swing(int)", "Fighter.OnlyInEditor") && has("Fighter.Swing(int)", "Fighter.OnlyInGame"), "both sides of #if");
    assert.ok(!links.some((l) => l.called.name === "Fighter.Forgotten"));
    assert.deepEqual(pieces.filter((p) => p.entryPoint).map((p) => p.name), ["Fighter.Update"]);
    assert.match(pieces.find((p) => p.name === "Sword.Hit")!.code, /^\/\/ how hard it lands/);
    assert.doesNotMatch(pieces.find((p) => p.name === "rest of file")!.code, /return/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("code that doesn't compile is refused, with the reason", { skip: !existsSync(unity) && "Unity isn't installed" }, async () => {
  const dir = await project({ "Assets/Bad.cs": "class A { void B() { Nowhere(); } }" });
  try {
    await assert.rejects(scanCode(dir), /does not compile[\s\S]*Bad\.cs.*Nowhere/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a shell script with a case in it is read, which broke the first grammar for Bash", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scan-sh-"));
  try {
    await writeFile(path.join(dir, "a.sh"), 'pick() {\n  case "${1:-}" in\n    up) echo up ;;\n  esac\n}\npick "$@"\n');
    assert.ok((await scanCode(dir)).pieces.some((p) => p.name === "pick"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
