import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { scanCode } from "./scan.ts";

const root = await mkdtemp(path.join(tmpdir(), "codeledger-lang-"));
after(() => rm(root, { recursive: true }));

// In every language: a method "hit" of Sword that calls "edge", and what both should be called.
const SAME: [file: string, code: string, hit: string, edge: string][] = [
  ["a.js", "class Sword { hit(a) { return a * edge(); } }\nconst edge = () => 3;", "Sword.hit", "edge"],
  ["b.ts", "export class Sword { hit(a: number): number { return a * edge(); } }\nfunction edge(): number { return 3; }", "Sword.hit", "edge"],
  ["c.tsx", "const edge = (): number => 3;\nexport function Hit() { return <b>{edge()}</b>; }", "Hit", "edge"],
  ["d.py", "class Sword:\n    def hit(self, a):\n        return a * edge()\n\ndef edge():\n    return 3\n", "Sword.hit", "edge"],
  ["e.rs", "struct Sword;\nimpl Sword { fn hit(&self, a: i32) -> i32 { a * edge() } }\nfn edge() -> i32 { 3 }", "Sword.hit", "edge"],
  ["f.go", "package a\ntype Sword struct{}\nfunc (s *Sword) hit(a int) int { return a * edge() }\nfunc edge() int { return 3 }", "Sword.hit", "edge"],
  ["G.java", "class Sword { int hit(int a) { return a * edge(); }\n static int edge() { return 3; } }", "Sword.hit", "Sword.edge"],
  ["h.kt", "class Sword { fun hit(a: Int): Int { return a * edge() } }\nfun edge(): Int = 3", "Sword.hit", "edge"],
  ["i.scala", "class Sword { def hit(a: Int): Int = a * edge()\n def edge(): Int = 3 }", "Sword.hit", "Sword.edge"],
  ["j.c", "static int edge(void) { return 3; }\nint *hit(int a) { a = a * edge(); return 0; }", "hit", "edge"],
  ["k.cpp", "int edge() { return 3; }\nstruct Sword { int hit(int a) { return a * edge(); } };\nint Sword::other() { return 1; }", "Sword.hit", "edge"],
  ["l.cs", "namespace N { class Sword { int Hit(int a) { return a * Edge(); } static int Edge() { return 3; } } }", "Sword.Hit", "Sword.Edge"],
  ["m.php", "<?php\nclass Sword { function hit($a) { return $a * edge(); } }\nfunction edge() { return 3; }", "Sword.hit", "edge"],
  ["n.rb", "class Sword\n  def hit(a)\n    a * edge()\n  end\n  def edge\n    3\n  end\nend", "Sword.hit", "Sword.edge"],
  ["o.swift", "class Sword { func hit(a: Int) -> Int { return a * edge() } }\nfunc edge() -> Int { return 3 }", "Sword.hit", "edge"],
  ["p.dart", "class Sword { int hit(int a) { return a * edge(); } }\nint edge() { return 3; }", "Sword.hit", "edge"],
  ["q.lua", "local function edge() return 3 end\nfunction hit(a) return a * edge() end", "hit", "edge"],
  ["r.sh", "edge() { echo 3; }\nhit() { edge; }", "hit", "edge"],
];

test("every language: functions get their names, their own code, and a link to what they call", async () => {
  // Three of each, because a grammar can work once and then never again.
  const all = SAME.flatMap(([file, code, hit, edge]) => ["", "x", "y"].map((n) => [n + file, code, hit, edge] as const));
  await Promise.all(all.map(([file, code]) => writeFile(path.join(root, file), code)));
  const { pieces, links } = await scanCode(root);
  const wrong: string[] = [];
  for (const [file, code, hit, edge] of all) {
    const own = pieces.filter((p) => p.file === file);
    const names = own.filter((p) => p.kind === "function").map((p) => p.name);
    if (!names.includes(hit) || !names.includes(edge)) wrong.push(`${file}: found ${names.join(", ")}`);
    else if (!links.some((l) => l.caller.file === file && l.caller.name === hit && l.called.file === file && l.called.name === edge)) wrong.push(`${file}: ${hit} isn't linked to ${edge}`);
    // Nothing of a file may be lost or counted twice.
    const size = (t: string) => t.replace(/\s/g, "").length;
    if (own.reduce((n, p) => n + size(p.code), 0) !== size(code)) wrong.push(`${file}: the pieces don't add up to the file`);
  }
  assert.deepEqual(wrong, []);
});

test("a syntax error is told by the language itself, and an empty folder is refused", async () => {
  const dir = await mkdtemp(path.join(root, "x-"));
  await assert.rejects(scanCode(dir), /has no code in a language this can read: JavaScript/);
  await writeFile(path.join(dir, "a.py"), "def f(:\n  pass\n");
  await assert.rejects(scanCode(dir, true), /does not compile \(python3 syntax\)[\s\S]*SyntaxError/);
  assert.ok((await scanCode(dir)).pieces.length);
});

test("what a page asks for is linked to the function that answers it", async () => {
  const dir = await mkdtemp(path.join(root, "web-"));
  await writeFile(path.join(dir, "main.go"), 'package a\nfunc start() {\n mux.HandleFunc("POST /v1/forms/{id}/review", review)\n mux.HandleFunc("GET /v1/forms/{id}", form)\n mux.HandleFunc("/v1/forms/scan", scan)\n}\nfunc review() {}\nfunc form() {}\nfunc scan() {}\n');
  await writeFile(path.join(dir, "app.py"), '@app.post("/v1/people")\ndef add():\n    pass\n\n@app.get("/v1/people")\ndef people():\n    pass\n');
  await writeFile(path.join(dir, "ui.js"), [
    "function save(id) { return send('POST', `/forms/${id ? 'a' : id}/review`); }".replace("send", "sendJson"),
    "function show(id) { return api('/forms/' + id); }", "function paper() { return fetch('/bff/v1/forms/scan?x=1', { method: 'POST' }); }",
    "function add() { return fetch('/v1/people', { method: 'POST' }); }", "function all() { return fetch('/v1/people'); }", "function other() { return fetch('/v1/nothing/here'); }", "function text() { return s.startsWith('/v1/people'); }"].join("\n"));
  const { links } = await scanCode(dir);
  assert.deepEqual(links.filter((l) => l.by?.startsWith("web")).map((l) => `${l.caller.name} -> ${l.called.name}: ${l.by}`).sort(), [
    "add -> add: web POST /v1/people", "all -> people: web GET /v1/people", "paper -> scan: web ANY /v1/forms/scan", "save -> review: web POST /v1/forms/{id}/review", "show -> form: web GET /v1/forms/{id}"]);
});
