import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { splitDocument } from "./split.ts";

test("the local model gets the same first text for every file, goes on in one talk after a mistake, and its marks become real ones", async () => {
  const doc = (body: string) => `# T\n## What it does\nx\n## How it works\nx\n## Functions\n${body}\n## Known limits\nNone`;
  const entry = (n: number) => `=== fn_${n} | helper | Late Fee,delivery ===\n**What:** a\n**Why:** b\n**Watch out:** c\n`;
  const answers = [doc(entry(1)), "NONE", doc(entry(1) + entry(2)), doc("wrong"), "- fn_3: it does b", doc(entry(3)).replace(/\n## Known[^]*/, "")];
  const asked: { messages: { role: string; content: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") return void res.end("{}");
    let body = "";
    for await (const c of req) body += c;
    asked.push(JSON.parse(body));
    const text = answers.shift()!;
    for (const t of [text.slice(0, 50), text.slice(50)]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`);
  }).listen(0);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/`; // as people copy it
  const { createLocal } = await import("./local.ts");
  const local = createLocal(() => ({ auto: true, name: "", url, model: "m", command: "", memoryGb: 0, agent: "" }));
  assert.deepEqual(await local.models(url), { models: [], error: "The server runs, but has no model yet" });
  assert.match((await local.models("http://127.0.0.1:1")).error!, /Nothing answers/);
  const got: string[] = [];
  const turn = (job: number, again: boolean, ids: number[]) => {
    const marks = ids.map((n) => `fn_${n}`);
    return local.turn(job, again, async () => ({ task: `Explain ${job}`, key: "abcd", note: "", functions: marks.map((mark) => ({ mark, name: mark, usedBy: "x" })), code: "code" }), async (m) => {
      const cut = splitDocument(m, "abcd", { required: marks, inBuild: marks, inProject: marks });
      if (!cut.ok) throw new Error(cut.errors.join("\n"));
      got.push(...cut.entries.map((e) => `${e.functionId} ${e.type} ${e.tags}`));
    }, new AbortController().signal);
  };
  assert.deepEqual(await turn(1, false, [1, 2]), { agentId: null, error: null, tokensIn: 14, tokensOut: 6 });
  assert.deepEqual(got, []);
  await turn(1, true, [1, 2]);
  assert.deepEqual(got, ["fn_1 helper late-fee,delivery", "fn_2 helper late-fee,delivery"]);
  await turn(2, false, [3]);
  assert.deepEqual(asked[2]!.messages.slice(0, 2), asked[0]!.messages);
  assert.match(asked[1]!.messages[3]!.content, /check your document/);
  assert.match(asked[2]!.messages[3]!.content, /fn_2: needs exactly one entry, found 0/);
  assert.equal(got.at(-1), "fn_3 helper late-fee,delivery"); // the corrected one was handed in
  assert.equal(asked[3]!.messages[0]!.content, asked[0]!.messages[0]!.content);
  assert.doesNotMatch(asked[0]!.messages.map((m) => m.content).join(), /abcd/); // the key would change it each time
  local.stop();
  server.close();
});

test("a type that isn't on the list becomes a helper instead of costing the whole document", async () => {
  const { withMarks } = await import("./local.ts");
  assert.match(withMarks("## Functions\n=== fn_3 | test | paths ===\n**What:** a\n**Why:** b\n**Watch out:** c\n## Known limits\nNone", "k"), /START function=fn_3 type=helper tags=paths/);
});

test("corrected entries go into their places when the model sends only those", async () => {
  const { corrected } = await import("./local.ts");
  const e = (n: number, t: string) => `=== fn_${n} | helper | a,b ===\n**What:** ${t}\n`;
  const before = `# T\n## Functions\n${e(1, "one")}\n${e(2, "two")}\n## Known limits\nNone`;
  const after = corrected(before, `Here it is:\n${e(2, "better, for $1")}`);
  assert.equal(after, `# T\n## Functions\n${e(1, "one")}\n${e(2, "better, for $1")}\n## Known limits\nNone`);
  const whole = before.replace("one", "all");
  assert.equal(corrected(before, whole), whole);
});
