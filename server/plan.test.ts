import assert from "node:assert/strict";
import { test } from "node:test";
import { billingProblem } from "./plan.ts";

const plan = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" };

test("only a plan sign-in without billed credentials is allowed", () => {
  assert.equal(billingProblem({}, plan), null);
  assert.match(billingProblem({ ANTHROPIC_API_KEY: "x" }, plan)!, /per token/);
  assert.match(billingProblem({ CLAUDE_CODE_USE_BEDROCK: "1" }, plan)!, /per token/);
  assert.match(billingProblem({}, { loggedIn: false })!, /not signed in/);
  assert.match(billingProblem({}, { loggedIn: true, authMethod: "api_key" })!, /not a Claude plan/);
});
