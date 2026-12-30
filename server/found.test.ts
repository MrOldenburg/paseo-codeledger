import assert from "node:assert/strict";
import { test } from "node:test";
import { inside, mayAdd } from "./found.ts";

test("a git project is added when it's opened; a plain folder, a parent of projects and a removed one wait for a yes", () => {
  assert.equal(mayAdd("/p/a", true, ["/p/a", "/p/a-2", "/p"], []), true);
  assert.equal(mayAdd("/p/a", false, [], []), false);
  assert.equal(mayAdd("/p", true, ["/p/a"], []), false);
  assert.equal(mayAdd("/p/a", true, [], ["/p/a"]), false);
  assert.ok(inside("/p/a/src", "/p/a") && !inside("/p/a-2", "/p/a"));
});
