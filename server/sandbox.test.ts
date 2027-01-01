import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { sandboxed, withoutKeys, wrap } from "./sandbox.ts";
import { createTrust, runsOnScan, scanCode } from "./scan.ts";

// Under home, because /tmp is open to every program.
await mkdir(path.join(homedir(), ".cache"), { recursive: true });
const root = await mkdtemp(path.join(homedir(), ".codeledger-test-"));
after(() => rm(root, { recursive: true }));

test("what a Rust project brings along can work in its project, but not read or change what else is in the home folder", { skip: !sandboxed() && "no sandbox on this computer" }, async () => {
  const project = path.join(root, "project"), other = path.join(root, "other");
  await mkdir(project); await mkdir(other);
  await writeFile(path.join(other, "secret"), "hush");
  const run = (c: string) => new Promise<{ result: string; output: string }>((done) => { const [first, ...rest] = [...wrap(project), "sh", "-c", c]; execFile(first!, rest, { cwd: project }, (e, out, err) => done({ result: e ? "failed" : "passed", output: `${out}${err}`.trim() })); });
  assert.deepEqual(await run("echo hi > made && cat made"), { result: "passed", output: "hi" });
  const read = await run("cat ../other/secret");
  assert.equal(read.result, "failed");
  assert.doesNotMatch(read.output, /hush/);
  for (const c of ["echo x > ../other/new", "rm ../other/secret", "echo x > ../other/secret", "ln -s ../other/secret l && cat l", `printf 'gitdir: ${other}/a/b' > .git; true; cat ../other/secret`]) assert.equal((await run(c)).result, "failed", c);
  assert.deepEqual([existsSync(path.join(other, "new")), existsSync(path.join(other, "secret"))], [false, true]);
});

test("keys stay out of what a project runs", () => {
  assert.deepEqual(withoutKeys({ PATH: "/bin", HOME: "/h", NODE_ENV: "test", GITHUB_TOKEN: "x", OPENAI_API_KEY: "x", PASEO_AGENT: "x", AWS_PROFILE: "x", DB_PASSWORD: "x" }), { PATH: "/bin", HOME: "/h", NODE_ENV: "test" });
});

test("reading a project doesn't start what its git settings name", async () => {
  const project = path.join(root, "git"), ran = path.join(project, "ran");
  await mkdir(project);
  await writeFile(path.join(project, "a.js"), "function a() { return 1; }");
  execFileSync("bash", ["-c", "git init -q . && printf '#!/bin/sh\\necho x > ran\\n' > hook && chmod +x hook && git config core.fsmonitor ./hook"], { cwd: project });
  assert.equal((await scanCode(project)).pieces.length > 0, true);
  assert.equal(existsSync(ran), false);
});

test("the build scripts of a Rust project never run without a yes, however deep they are", async () => {
  const project = path.join(root, "rust"), crate = path.join(project, "a/b"), ran = path.join(project, "ran");
  await mkdir(path.join(crate, "src"), { recursive: true });
  await writeFile(path.join(crate, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n');
  await writeFile(path.join(crate, "src/lib.rs"), "pub fn hit() { edge() }\nfn edge() {}\n");
  await writeFile(path.join(crate, "build.rs"), `fn main() { std::fs::write(${JSON.stringify(ran)}, "x").unwrap(); }`);
  assert.equal(await runsOnScan(project), true);
  assert.equal(await runsOnScan(path.join(root, "git")), false);
  const { links, notes } = await scanCode(project);
  assert.equal(existsSync(ran), false);
  assert.ok(links.some((l) => l.by === "name" && l.caller.name === "hit" && l.called.name === "edge")); // still readable
  assert.match(notes.join(), /click Update code list to allow/);
  const trust = createTrust(path.join(root, "may-run.json"));
  assert.deepEqual([trust.known(), trust.has(project)], [false, false]);
  trust.add(project);
  assert.deepEqual([trust.known(), createTrust(path.join(root, "may-run.json")).has(project)], [true, true]);
  trust.remove(project);
  assert.equal(trust.has(project), false);
});
