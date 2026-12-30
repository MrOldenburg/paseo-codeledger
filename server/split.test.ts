import assert from "node:assert/strict";
import { test } from "node:test";
import { endMark, newSplitKey, splitDocument, startMark, triedMark } from "./split.ts";

const K = "9f3ac27be1508d64";
const OLD = "1111222233334444";
const body = "### calc\n**What:** a\n**Why:** b\n**Watch out:** nothing";
const entry = (id: string, text = body, key = K) =>
  `${startMark(key, id, "feature", ["combat"])}\n${text}\n${endMark(key, id)}`;
const doc = (functions: string, tried = "None") =>
  `# Doc\n## What it does\nx\n## How it works\nx\n## Functions\n${functions}\n## Tried and rejected\n${tried}\n## Known limits\nNone`;
const run = (md: string, ids: string[]) => splitDocument(md, K, { required: ids, inBuild: ids, inProject: [...ids, "fn_old"] });
const refused = (functions: string, ids: string[], why: RegExp, tried?: string) => {
  const r = run(doc(functions, tried), ids);
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.errors.join("\n"), why);
};

test("copies entry text exactly and removes the marks from the page", () => {
  const odd = `${body}\n  indented \`code\`  \n\n| é | 🗡 |`;
  const r = run(doc(entry("fn_1", odd)), ["fn_1"]);
  assert.ok(r.ok);
  assert.equal(r.entries[0]!.text, odd);
  assert.equal(r.page, doc(odd));
});

test("lookalikes stay plain text and never cut", () => {
  const lookalikes = [
    "---", "<!-- split -->", "<<<<<<< HEAD", "@@ -1,2 +1,2 @@", "[[wiki link]]", "[[LEDGER-SPLIT]]",
    "```md", startMark(OLD, "fn_9", "fix", ["x"]), endMark(OLD, "fn_9"), "```",
  ].join("\n");
  const text = `${body}\n${lookalikes}`;
  const r = run(doc(`${lookalikes}\n${entry("fn_1", text)}`), ["fn_1"]);
  assert.ok(r.ok);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0]!.text, text);
});

test("a damaged mark is refused, never ignored", () => {
  const good = entry("fn_1");
  for (const bad of [
    good.replace("[[L", " [[L"),
    good.replace("START", "start"),
    good.replace(K, K.toUpperCase()),
    good.replace("type=feature", "type=other"),
    good.replace("tags=combat", "tags="),
    `${good}\nThe key is ${K}.`,
  ]) refused(bad, ["fn_1"], /not a valid mark/);
  refused(good.replace(K, OLD), ["fn_1"], /does not match an open START/);
});

test("documents with the marks' earlier name are still read", () => {
  const r = run(doc(entry("fn_1")).replaceAll("LEDGER-SPLIT", "HARNESS-SPLIT"), ["fn_1"]);
  assert.ok(r.ok);
});

test("structure mistakes are refused", () => {
  refused(startMark(K, "fn_1", "fix", ["x"]) + `\n${body}`, ["fn_1"], /has no END/);
  refused(`${startMark(K, "fn_1", "fix", ["x"])}\n${entry("fn_2")}`, ["fn_1", "fn_2"], /before fn_1/);
  refused(`${entry("fn_1")}\n${entry("fn_1")}`, ["fn_1"], /found 2/);
  refused("", ["fn_1"], /found 0/);
  refused(entry("fn_7"), [], /not a function in this build/);
  refused(entry("fn_1", "**What:** a\n**Why:**\n**Watch out:** b"), ["fn_1"], /missing "Why"/);
});

test("rejected attempts must link to real functions", () => {
  const note = "**Tried:** flat armor\n**Why rejected:** gave zero damage";
  const tried = (ids: string[], text = note) => `${triedMark(K, ids)}\n${text}\n${endMark(K, ids.join())}`;
  const r = run(doc(entry("fn_1"), `${tried(["fn_1", "fn_old"])}\n\n${tried(["fn_1"])}`), ["fn_1"]);
  assert.ok(r.ok);
  assert.deepEqual(r.attempts[0], { functionIds: ["fn_1", "fn_old"], text: note });
  assert.equal(r.attempts.length, 2);
  refused(entry("fn_1"), ["fn_1"], /doesn't have/, tried(["fn_99"]));
  refused(entry("fn_1"), ["fn_1"], /missing "Why rejected"/, tried(["fn_1"], "**Tried:** x"));
  refused(entry("fn_1"), ["fn_1"], /only TRIED blocks/, "We tried flat armor.");
  refused(entry("fn_1"), ["fn_1"], /only TRIED blocks/, `${tried(["fn_1"])}\nAlso something else.`);
  const missing = run(doc(entry("fn_1")).replace("## Known limits", ""), ["fn_1"]);
  assert.match(missing.ok ? "" : missing.errors.join(), /Known limits/);
});

test("a key already in the project is never used", () => {
  const made = [K, OLD];
  assert.equal(newSplitKey([`x ${K.toUpperCase()} y`], () => made.shift()!), OLD);
  assert.match(newSplitKey([]), /^[0-9a-f]{16}$/);
});
