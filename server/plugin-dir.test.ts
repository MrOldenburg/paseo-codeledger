import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findPluginDir } from "./plugin-dir.ts";

test("the plugin's folder is found again after Paseo moved it, and another version isn't mistaken for it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codeledger-dir-"));
  const make = async (dir: string, id: string) => {
    await mkdir(path.join(dir, "server"), { recursive: true });
    await writeFile(path.join(dir, "server/install.json"), JSON.stringify({ id, dir }));
  };
  const staged = path.join(root, ".staging/a/checkout");
  await make(staged, "new");
  assert.equal(findPluginDir({ id: "new", dir: staged }), staged);
  await make(path.join(root, "codeledger/old/checkout"), "old");
  await rename(path.join(root, ".staging/a"), path.join(root, "codeledger/b"));
  assert.equal(findPluginDir({ id: "new", dir: staged }), path.join(root, "codeledger/b/checkout"));
  assert.throws(() => findPluginDir({ id: "gone", dir: staged }), /can't find its own folder/);
  await rm(root, { recursive: true });
});
