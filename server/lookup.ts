import { readFileSync } from "node:fs";
import path from "node:path";
import * as util from "node:util";
import { type createAnswers, isTest } from "./answers.ts";

/** Without impact and path: measured on December 29, 2026, agents that have them open more functions and cost more for the same answer. They serve the window. */
export const FOR_AGENTS = ["find", "code", "callers", "document", "file", "changes"] as const;
export const QUESTIONS = [...FOR_AGENTS, "impact", "path"] as const;
// In Node since 22.15, but not yet in the types used here.
const { diff } = util as unknown as { diff: (a: string[], b: string[]) => [-1 | 0 | 1, string][] };
const { escape } = RegExp as unknown as { escape: (text: string) => string };
const MOST = 40;
const MOST_AT_ONCE = 4;
const list = (names: string[]) => (names.length > MOST ? `${names.slice(0, MOST).join(", ")} and ${names.length - MOST} more` : names.join(", ") || "nothing");

/** Only the lines that differ, with two lines around them. "-" was there before, "+" is there now. */
export function difference(before: string, now: string) {
  // One entry per line: 0 in both, -1 and 1 in only one of the two.
  const lines = diff(before.split("\n"), now.split("\n")).map(([side, text]) => ({ mark: side === 0 ? " " : side === 1 ? "-" : "+", text }));
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.mark !== " "));
  return lines.flatMap((l, i) => (near[i] ? [`${l.mark} ${l.text}`] : i === 0 || near[i - 1] ? ["  ..."] : [])).join("\n");
}

/** Answers for an agent: short, plain, and about the current version. The past only comes when asked for, and then as the lines that differ. */
export async function lookUp(answers: ReturnType<typeof createAnswers>, projectId: number, question: (typeof QUESTIONS)[number], name: string, file?: string, version?: number, source: Source = () => undefined): Promise<string> {
  const names = question === "find" || question === "file" || question === "path" ? [name] : name.split(/,(?![^(]*\))/).map((n) => n.trim()).filter(Boolean);
  if (names.length > 1) {
    if (names.length > MOST_AT_ONCE) throw new Error(`At most ${MOST_AT_ONCE} functions at a time. Take the ones on the path you are following; the others can wait until something points to them.`);
    return (await Promise.all(names.map((n) => lookUp(answers, projectId, question, n, file, version, source).catch((e: Error) => e.message)))).join("\n\n");
  }
  try {
    return await one(answers, projectId, question, name, file, version, source);
  } catch (error) {
    const same = (error as { same?: string[] }).same;
    if (!same) throw error;
    return (await Promise.all(same.map((id) => one(answers, projectId, question, id, undefined, version, source)))).join("\n\n");
  }
}

/** What the functions in these answers use and are used by, with what each does, so that nobody opens one only to find out. */
export async function nearby(answers: Pick<ReturnType<typeof createAnswers>, "near">, projectId: number, text: string) {
  const ids = [...text.matchAll(/^\S.* \(fn_(\d+)\) · /gm)].map((m) => Number(m[1]));
  return ids.length ? (await answers.near(projectId, ids)).map((r) => `${r.name}: ${r.code ?? r.says.slice(0, 160)}`) : [];
}
export const withNearby = (text: string, lines: string[]) => (lines.length ? `${text}\n\nWhat the functions around them do:\n${lines.join("\n")}` : text);

/** The text of a file as it is now, by its path in the project. */
export type Source = (file: string) => string | undefined;
export function sourceIn(folder: string): Source {
  const texts = new Map<string, string | undefined>();
  return (file) => {
    if (!texts.has(file)) try { texts.set(file, readFileSync(path.join(folder, file), "utf8")); } catch { texts.set(file, undefined); }
    return texts.get(file);
  };
}
/** The line a piece of code starts at. Undefined if the file has changed there since the last scan. */
const startOf = (code: string, text: string | undefined) => {
  const at = text?.indexOf(code) ?? -1;
  return at < 0 ? undefined : text!.slice(0, at).split("\n").length;
};

type Node = { id: number; name: string; file: string; kind: string; code: string; says: string };
const title = (n: Node, source: Source) => { const at = n.kind === "function" ? startOf(n.code, source(n.file)) : undefined; return `${n.name}${n.kind === "function" ? ` (fn_${n.id})` : ""} · ${n.file}${at ? `:${at}` : ""}${n.says ? ` · ${n.says.slice(0, 160)}` : ""}`; };
/** Where one calls the other: the line, and as many after it as wanted, since what happens to the result often decides. A web call has the address there, not the name. */
export function callIn(code: string, called: string, by = "", more = 0) {
  const word = by.startsWith("web ") ? by.split(/[/{}]/).filter((s) => /^[\w.-]+$/.test(s) && !/^(v\d+|id|\w*_id)$/.test(s)).at(-1) : called.split("(")[0]!.split(".").at(-1);
  const lines = code.split("\n"), named = new RegExp(`(?<![\\p{L}\\p{N}_])${escape(word ?? called)}(?![\\p{L}\\p{N}_])`, "u");
  const fits = (l: string) => named.test(l) && !/^\s*(\/\/|\*|#)/.test(l);
  const first = lines.findIndex((l) => fits(l) && new RegExp(`${escape(word ?? called)}\\s*(::<[^>]*>)?\\(`).test(l) && !(l === lines[0])), at = first < 0 ? lines.findIndex(fits) : first;
  return at < 0 ? [] : lines.slice(at, at + 1 + more).map((l) => l.trim().slice(0, 170)).filter(Boolean);
}

/** Fixed values the code uses that are set elsewhere in its file. Without them whoever reads it goes looking for the number. */
export function valuesFor(code: string, text: string | undefined) {
  if (!text) return [];
  const used = new Set(code.match(/[\p{L}_][\p{L}\p{N}_]{2,}/gu));
  return text.replace(code, "").split("\n").filter((l) => {
    if (!/^\S|\b(const|static|readonly|final)\b/.test(l) || !/["'\d]/.test(l.slice(l.search(/=|#define/)))) return false;
    return [...l.matchAll(/#define\s+(\w+)|([\p{L}_][\p{L}\p{N}_]*)\s*(?::[^=,]+)?=(?![=>])/gu)].some((m) => !/[({]/.test(l.slice(0, m.index)) && used.has((m[1] ?? m[2])!));
  }).slice(0, 8).map((l) => l.trim().slice(0, 200));
}

async function one(answers: ReturnType<typeof createAnswers>, projectId: number, question: (typeof QUESTIONS)[number], name: string, file: string | undefined, version: number | undefined, source: Source) {
  if (question === "find") {
    const found = await answers.rank(projectId, name);
    const { documents } = await answers.search(name, projectId);
    if (!found.length && !documents.length) throw new Error(`Nothing found for: ${name}. Try one word from a name, a file or the code.`);
    return [
      ...found.map((f) => {
        const at = (source(f.file)?.split("\n").findIndex((l) => l.trim() === f.line) ?? -1) + 1;
        return `${f.name} (fn_${f.id}) · ${f.file}${at && f.line ? `:${at}` : ""}${f.told ? ` · ${f.told}` : ""}${f.line ? ` · ${f.line.slice(0, 160)}` : ""}`;
      }),
      ...documents.slice(0, 2).map((d) => `document ${d.id} · ${d.title}`),
    ].join("\n");
  }
  if (question === "document") {
    const id = Number(/\d+/.exec(name)?.[0]);
    if (!id) throw new Error('Give the number of the document, which "find" and "code" tell you');
    return answers.document(projectId, id);
  }
  if (question === "file") {
    const found = await answers.inFile(projectId, name);
    if (!found.length) throw new Error(`No scanned file named ${name}`);
    const files = Map.groupBy(found.filter((f) => f.kind === "function"), (f) => f.file_path as string);
    return [...files].map(([path, functions]) => `${path}\n${functions.map((f) => f.name).join("\n")}`).join("\n\n") || "No functions in it";
  }
  if (question === "callers") {
    const { id, name: whole, functions } = await answers.impact(projectId, name, file);
    const direct = functions.filter((f) => f.steps === 1), tests = direct.filter((f) => isTest(f.file)), further = functions.filter((f) => f.steps === 2);
    const call = new RegExp(`(?<![\\p{L}\\p{N}_])${escape(whole.split("(")[0]!.split(".").at(-1)!)}(?![\\p{L}\\p{N}_])`, "u");
    // Each call with its line: whoever changes the function has to visit it, and what is handed over often answers the question.
    const files = [...Map.groupBy(direct.filter((f) => !tests.includes(f)), (f) => f.file)].map(([path, fs]) => [path, ...fs.flatMap((f) => {
      const lines = (f.code ?? "").split("\n"), text = source(path), start = startOf(f.code ?? "", text);
      // What stands outside functions is gathered from all over the file, so there each line is looked for on its own.
      const loose = start ? [] : (text ?? "").split("\n");
      const calls = lines.flatMap((l, i) => {
        const m = call.exec(l);
        if (!m || l.trim().startsWith("//")) return [];
        const at = start ? start + i : loose.indexOf(l) + 1;
        return [`  ${f.kind === "function" ? f.name : "outside functions"}${at ? ` :${at}` : ""} ${l.slice(m.index).split(";")[0]!.trim().slice(0, 100)}`];
      });
      return calls.length ? calls : [`  ${f.name}`];
    })].join("\n"));
    return [
      `${whole} (fn_${id}): called by ${direct.length - tests.length} functions${tests.length ? ` and ${tests.length} tests` : ""}.`, ...files,
      ...(tests.length ? [`Tests: ${[...Map.groupBy(tests, (f) => f.file)].map(([path, fs]) => `${path}: ${list(fs.map((f) => f.name))}`).join("; ")}`] : []),
      ...(further.length ? [`One step further: ${list(further.map((f) => f.name))}`] : []),
    ].join("\n");
  }
  if (question === "path") {
    const [from, to] = name.split(/\s+to\s+|\s*->\s*|\s*,\s*(?![^(]*\))/).map((n) => n.trim());
    if (!from || !to) throw new Error('Give two functions: "A.One to B.Two"');
    const found = await answers.path(projectId, from, to);
    if (!found) return `No chain of calls leads from ${from} to ${to}, or back. What joins them may be shared data, an event or a timer.`;
    return [`${found.back ? `Only the other way round, from ${to} to ${from}` : "The shortest chain"}, ${found.chain.length - 1} calls:`, ...found.chain.flatMap((n, i) => {
      const next = found.chain[i + 1];
      return [title(n, source), ...(next ? [`    ${n.by.startsWith("web ") ? `over the web, ${n.by.slice(4)}: ` : ""}${callIn(n.code, next.name, n.by)[0] ?? "(not by name)"}`] : [])];
    })].join("\n");
  }
  if (question === "impact") {
    const t = await answers.reach(projectId, name, file), tests = t.reached.filter((r) => isTest(r.file) || /^\w*Tests?\./.test(r.name)), real = t.reached.filter((r) => !tests.includes(r));
    const at = (step: number) => real.filter((r) => r.step === step), far = real.filter((r) => r.step > 2);
    return [
      `${t.name} (fn_${t.id}): a change here can reach ${real.length} functions, ${at(1).length} of them directly.`,
      ...at(1).slice(0, 25).flatMap((r) => [title(r, source), ...callIn(r.code, t.name, r.by, at(1).length > 12 ? 0 : 2).map((l) => `    ${l}`)]), ...(at(1).length > 25 ? [`and ${at(1).length - 25} more: ask for callers`] : []),
      ...(at(2).length ? ["Through those:", ...at(2).slice(0, 25).map((r) => `  ${title(r, source)}\n      ${callIn(r.code, r.calls, r.by)[0] ?? `calls ${r.calls}`}`), ...(at(2).length > 25 ? [`  and ${at(2).length - 25} more`] : [])] : []),
      ...(far.length ? ["Further away:", ...[...Map.groupBy(far, (r) => r.file)].slice(0, 20).map(([f, rs]) => `  ${f}: ${rs.slice(0, 8).map((r) => r.name).join(", ")}${rs.length > 8 ? ` and ${rs.length - 8} more` : ""}`)] : []),
      ...(tests.length ? [`Tests: ${list(tests.map((r) => r.name))}`] : []),
    ].join("\n");
  }
  if (question === "changes") {
    const f = await answers.versions(projectId, name, file, version);
    const older = f.reasons.slice(1).map((r) => `v${r.version}`);
    return [
      `${f.name} · ${f.file} · v${f.version}${f.before ? ` compared with v${f.before.version}` : ", its only version so far"}`,
      ...(f.before ? [difference(f.before.code, f.code)] : []),
      ...(older.length > 1 ? [`Older versions: ${list(older)}`] : []),
      ...(f.triedBefore.length ? [`Tried before and rejected:\n${f.triedBefore.join("\n")}`] : []),
    ].join("\n");
  }
  const f = await answers.explain(projectId, name, file);
  // An out-of-date explanation describes code that is gone, so it is named but not handed over.
  const told = f.explanation && (f.docStatus === "current" || f.docStatus.startsWith("check")) ? f.explanation : null;
  const start = startOf(f.code, source(f.file));
  const text = source(f.file);
  const where = start ? `:${start}-${start + f.code.split("\n").length - 1}` : text === undefined ? "" : " (this code has changed since the last scan: read the file)";
  const head = `${f.name} (fn_${f.id}) · ${f.file}${where} · v${f.version}${f.docStatus.startsWith("check") ? " · documentation may be out of date: something it calls has changed" : ""}`;
  const users = f.calledBy.filter((c) => !isTest(c.file)).map((c) => c.name), tests = f.calledBy.length - users.length;
  return [
    head,
    ...(told ? [told] : f.explanation ? ["Its documentation describes an older version, so it is left out."] : []),
    ...(f.documentId && told ? [`More: document ${f.documentId}`] : []),
    `Uses: ${list(f.calls)}`,
    `Used by: ${list(users)}${tests ? `${users.length ? ", and" : ","} ${tests} tests` : ""}`,
    ...(f.triedBefore.length ? [`${f.triedBefore.length} rejected attempts are on record: ask for changes before changing it.`] : []),
    ...((values) => (values.length ? [`Values set elsewhere in the file:\n${values.join("\n")}`] : []))(valuesFor(f.code, text)),
    "", f.code,
  ].join("\n");
}
