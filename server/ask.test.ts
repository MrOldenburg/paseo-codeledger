import assert from "node:assert/strict";
import { test } from "node:test";
import { createAsk } from "./ask.ts";

test("a question is answered from the notes, or after looking at the code, and the first text stays the same", async () => {
  const said = ["LOOK code: A.Hit\nLOOK find: late fee", "`A.Hit` adds 1.", "From the notes."];
  const talks: { role: string; content: string }[][] = [];
  const answers = {
    notes: async () => ({ count: 2, books: ["OTHER", "NOTE"], bookOf: new Map([[7, 1]]) }), near: async () => [], search: async () => ({ functions: [], documents: [] }), rank: async (_: number, text: string) => (/Hit/.test(text) ? [{ id: 7, name: "A.Hit", file: "a.cs" }] : []),
    explain: async () => ({ id: 7, name: "A.Hit", file: "a.cs", version: 1, code: "x + 1", docStatus: "current", explanation: null, calls: [], calledBy: [], triedBefore: [] }),
  };
  const local = { up: async () => true, start: async () => {}, ask: async (talk: never[], _s: unknown, onText?: (t: string) => void) => { talks.push([...talk]); const t = said.shift()!; onText?.(t); return t; } };
  const ask = createAsk({ answers: answers as never, local: local as never, source: async () => () => "x + 1" });
  await ask.ask(1, "What does Hit do?");
  await ask.ask(1, "And then?");
  const { asked: [second, first], notes, books, ready } = await ask.read(1);
  assert.deepEqual([notes, books, ready], [2, 2, 1]);
  assert.deepEqual([first!.state, first!.answer, first!.looked], ["done", "`A.Hit` adds 1.", ["code A.Hit", "find late fee"]]);
  assert.match(talks[1]!.at(-1)!.content, /A\.Hit \(fn_7\) · a\.cs:1-1[\s\S]*x \+ 1[\s\S]*Nothing found for: late fee/);
  assert.deepEqual([second!.answer, second!.looked], ["From the notes.", []]);
  assert.ok(talks.every((t) => t[0]!.content === talks[0]![0]!.content && t[0]!.content.endsWith("NOTE")));
  assert.deepEqual(talks[2]!.slice(1).map((m) => m.content), ["What does Hit do?", "`A.Hit` adds 1.", "And then?"]);
  ask.clear(1);
  assert.deepEqual((await ask.read(1)).asked, []);
});
