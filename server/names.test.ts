import assert from "node:assert/strict";
import { test } from "node:test";
import { ago, explained, fenced, inShort, isNamed, leavesPc, linkable, NAME } from "../shared/names.ts";

test("names in a chat are found, files are not, and they lead to the function meant", () => {
  const first = (s: string) => NAME.exec(s)?.[0];
  assert.deepEqual(["`StoryModel.Lean` now", "see receipt() here", "in PlayTest.cs", "the end. Then"].map(first), ["StoryModel.Lean", "receipt()", undefined, undefined]);
  assert.equal(linkable("`Talk.Own` in `Talk.cs`, `x = Talk.Own`\n```\n`Talk.Own`\n```\n`fn_12`"), "Talk.Own in `Talk.cs`, `x = Talk.Own`\n```\n`Talk.Own`\n```\nfn_12");
  assert.ok(isNamed("StoryModel.Lean", "Lean()") && isNamed("Talk.Ask(string)", "Talk.Ask") && !isNamed("Talk.AskAll", "Talk.Ask") && !isNamed("BigTalk.Ask", "Talk.Ask"));
});

test("an explanation written as one block comes apart into its parts", () => {
  const e = explained("**What:** Adds a fee. It uses `Fees.Of`.\n**Why:** The sums must match.\n**Watch out:** It changes the order. `Send` must run first.")!;
  assert.deepEqual(e, { what: "Adds a fee.\n\nIt uses `Fees.Of`.", why: "The sums must match.", watch: "- It changes the order.\n- `Send` must run first." });
  assert.equal(explained("**What:** A.\n**Why:** B.\n**Watch out:**\n- one\n- two")!.watch, "- one\n- two");
  assert.equal(explained("**What:** A.\n**Why:** B.\n**Watch out:** Nothing special.")!.watch, null);
  assert.equal(inShort("**What:** Adds 1.5 to it. Then stops.\n**Why:** B.\n**Watch out:** C."), "Adds 1.5 to it.");
  assert.equal(explained("free text"), null);
});

test("ago is short, and becomes a date after a week", () => {
  const now = Date.UTC(2026, 11, 29, 12), before = (minutes: number) => ago(now - minutes * 60_000, now);
  assert.deepEqual([0, 1, 59, 60, 150, 60 * 24, 60 * 24 * 3].map(before), ["just now", "1 minute ago", "59 minutes ago", "1 hour ago", "2 hours ago", "1 day ago", "3 days ago"]);
  assert.match(before(60 * 24 * 30), /2026/);
});

test("no picture is ever shown from a model's text, and shown code can't get out of its frame", () => {
  // In blocks too: what looks like one here may not be one to whoever draws it.
  for (const t of ["![x](https://e.com/?q=code)", "![a[b]c][r]\n[r]: https://e.com", "```\n~~~\n```\n![x](https://e.com)", '<img src="https://e.com">', "< IMG src=x>"]) assert.doesNotMatch(linkable(t), /!\[|<\s*img/i);
  assert.equal(linkable("[a](b.ts) a < b, Vec<String>"), "[a](b.ts) a < b, Vec<String>");
  assert.equal(fenced("a\n~~~~~\n![x](y)", "ts"), "~~~~~~ts\na\n~~~~~\n![x](y)\n~~~~~~");
});

test("it is said when a model for the notes isn't on this PC", () => {
  for (const url of ["http://127.0.0.1:8080", "localhost:11434/v1", "http://LOCALHOST", "http://[::1]:1234/", "http://0.0.0.0:80", ""]) assert.equal(leavesPc(url, "qwen4:35b"), null, url);
  for (const url of ["https://api.openai.com/v1", "http://192.168.1.5:8080", "http://127.evil.com", "http://localhost.evil.com", "http://localhost@evil.com", "http://localhost:80@evil.com", "http://[2001:db8::1]:80"]) assert.match(leavesPc(url, "m") ?? "", /not this PC/, url);
  for (const model of ["gpt-oss:120b-cloud", "kimi-k2.6:cloud"]) assert.match(leavesPc("http://127.0.0.1:11434", model)!, /cloud model/);
  assert.equal(leavesPc("http://127.0.0.1:11434", "cloudy:7b"), null);
});
