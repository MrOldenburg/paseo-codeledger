import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocal } from "./local.ts";

test("without a model, or without a running server, it says so and starts nothing", async () => {
  const set = { auto: true, name: "", url: "http://127.0.0.1:1", model: "m" };
  await assert.rejects(createLocal(() => ({ ...set, model: "" })).ready(), /No model is set up/);
  await assert.rejects(createLocal(() => set).ready(), /server stopped answering. Nothing answers/);
});
