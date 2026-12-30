import assert from "node:assert/strict";
import { test } from "node:test";
import { liveSteps } from "./live.ts";

test("an agent's steps become what it looked up, read and changed, newest first", () => {
  const call = (name: string, detail: object, status = "completed") => ({ type: "tool_call", name, callId: name, status, detail: detail as never });
  const steps = liveSteps([
    { type: "assistant_message", text: "Hello" },
    call("mcp__paseo__ledger_code", { type: "unknown", input: { question: "use", name: "Lean" }, output: { output: "StoryModel.Lean (fn_24) · a.cs · v3\nUses: nothing\nTalk.Ask(string) (fn_7) · b.cs\nStoryModel.Lean (fn_24)" } }),
    call("Read", { type: "read", filePath: "/p/src/a.cs" }),
    call("ToolSearch", { type: "unknown", input: {} }),
    call("Edit", { type: "edit", filePath: "/p/src/a.cs", oldString: "a();\nold();", newString: "a();\nnew();" }, "running"),
  ], "/p");
  assert.deepEqual(steps.map((s) => `${s.did} ${s.what} ${s.state}`), ["changed src/a.cs running", "read src/a.cs completed", "looked up use: Lean completed"]);
  assert.match(steps[0]!.diff!, /^- old\(\);$[\s\S]*^\+ new\(\);$/m);
  assert.deepEqual(steps[2]!.functions, [{ id: 24, name: "StoryModel.Lean", says: "" }, { id: 7, name: "Talk.Ask", says: "" }]);
});
