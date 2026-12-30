import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { Asked } from "../shared/job.ts";
import type { createAnswers } from "./answers.ts";
import type { createLocal, Message } from "./local.ts";
import { lookUp, type Source } from "./lookup.ts";

const LOOKS = 4; // rounds of looking up before it has to answer
const LOOK = /^\s*LOOK (find|code|callers): *(.+)$/gm;

// The engine keeps what it has read of this text and the notes behind it. New notes come last, so that only they have to be read.
const HOW = `You answer questions about one project's code, for the person who works on it. Below stand the approved notes on its functions.

If the notes answer the whole question, answer it. If they leave something open, or the question is about exact conditions, values or a cause, look at the code first. To look something up, reply with nothing but one to three such lines:
LOOK find: a few words
LOOK code: Class.Function
LOOK callers: Class.Function
You then get what was found, and can answer or look further.

To find a bug, begin where it shows: one function. Follow only the path that leads there, one step at a time. Stop as soon as you can name the line that causes it.

Say only what the notes or the code show, and say it when something stays open. Name functions in full, such as \`Orders.Close\`. Begin with the answer itself, and be short.

The notes:

`;

/** Questions to the model on this PC, about the project's notes. Costs no Claude tokens. */
export function createAsk({ answers, local, source, kept }: { answers: ReturnType<typeof createAnswers>; local: Pick<ReturnType<typeof createLocal>, "ask" | "up" | "start">; source: (projectId: number) => Promise<Source>; /** Where is noted which books the engine has saved. */ kept?: string }) {
  const asked = new Map<number, Asked[]>(); // for as long as the plugin runs
  const stop = new AbortController();
  let last = 0;
  const lastBook = new Map<number, string>();
  const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
  const read = new Set<string>(); // the texts the engine has read and saved
  if (kept) try { for (const h of JSON.parse(readFileSync(kept, "utf8")) as string[]) read.add(h); } catch {} // none yet
  const has = (text: string) => read.has(hash(text));
  const done = (text: string) => { if (!has(text)) { read.add(hash(text)); if (kept) writeFileSync(kept, JSON.stringify([...read])); } };
  const system = (text: string): Message => ({ role: "system", content: text });
  /** The notes on what the question is about. A question that names nothing goes on in the same ones. */
  async function bookFor(projectId: number, question: string) {
    const best = await answers.rank(projectId, question);
    const vote = (books: string[], bookOf: Map<number, number>) => {
      const votes = books.map(() => 0);
      best.forEach((f, i) => { const b = bookOf.get(f.id); if (b !== undefined) votes[b]! += 1 / (i + 1); });
      const most = Math.max(0, ...votes);
      return most ? books[votes.indexOf(most)]! : undefined;
    };
    const { books, bookOf } = await answers.notes(projectId);
    const book = vote(books, bookOf);
    const text = book ? HOW + book : (lastBook.get(projectId) ?? HOW + (books[0] ?? ""));
    lastBook.set(projectId, text);
    return text;
  }

  async function answer(projectId: number, a: Asked) {
    const before = asked.get(projectId)!.filter((b) => b.state === "done" && b.id < a.id).slice(-2);
    const book = await bookFor(projectId, a.question);
    const talk: Message[] = [system(book), ...before.flatMap((b): Message[] => [{ role: "user", content: b.question }, { role: "assistant", content: b.answer }]), { role: "user", content: a.question }];
    const code = await source(projectId);
    for (let round = 0; ; round++) {
      a.state = (await local.up()) ? "reading" : "starting";
      await local.start(stop.signal);
      a.state = "reading";
      const text = await local.ask(talk, stop.signal, (soFar) => {
        const looks = /^\s*(LOOK|L|LO|LOO)\b/.test(soFar);
        a.state = looks ? "looking" : "answering";
        a.answer = looks ? "" : soFar;
      });
      done(book);
      const looks = [...text.matchAll(LOOK)].slice(0, 3);
      if (!looks.length || round === LOOKS) {
        a.answer = text.replace(LOOK, "").trim() || "It kept looking things up and gave no answer. Try a narrower question.";
        return;
      }
      a.state = "looking";
      const found = await Promise.all(looks.map(async ([, what, name]) => {
        a.looked.push(`${what} ${name!.trim()}`);
        const got = await lookUp(answers, projectId, what as "find" | "code" | "callers", name!.trim(), undefined, undefined, code).catch((e: Error) => e.message);
        return `${what} ${name}:\n${got.length > 12_000 ? `${got.slice(0, 12_000)}\n(cut off here)` : got}`;
      }));
      talk.push({ role: "assistant", content: text }, { role: "user", content: `${found.join("\n\n")}\n\n${round + 1 === LOOKS ? "Now answer with what you have." : "Answer now if this is enough."}` });
    }
  }

  return {
    async read(projectId: number) {
      const { count, books } = await answers.notes(projectId);
      return { notes: count, books: books.length, ready: books.filter((b) => has(HOW + b)).length, asked: [...(asked.get(projectId) ?? [])].reverse() };
    },
    clear(projectId: number) { asked.set(projectId, (asked.get(projectId) ?? []).filter((a) => a.state !== "done" && a.state !== "failed")); },
    /** Comes back at once. What becomes of it is read. */
    ask(projectId: number, question: string) {
      const a: Asked = { id: ++last, question, answer: "", state: "reading", looked: [], seconds: 0 };
      const began = Date.now();
      asked.set(projectId, [...(asked.get(projectId) ?? []), a]);
      return answer(projectId, a)
        .then(() => { a.state = "done"; }, (e: unknown) => { a.state = "failed"; a.answer = e instanceof Error ? e.message : String(e); })
        .finally(() => { a.seconds = Math.round((Date.now() - began) / 1000); });
    },
    close: () => stop.abort(),
  };
}
