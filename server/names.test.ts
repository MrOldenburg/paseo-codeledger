import assert from "node:assert/strict";
import { test } from "node:test";
import { ago, explained, inShort, isNamed, linkable, NAME } from "../shared/names.ts";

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
