// Reads a project in any of the languages below and prints { pieces, links, notes } like Scanner.cs does.
// Runs as a program of its own, so that a large project doesn't hold up Paseo. Uses no AI.
//
// Functions come from tree-sitter. Links come from the language's own tool where there is one (exact), and are
// otherwise matched by name (a guess, and saved as such).
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Language, Parser } from "web-tree-sitter";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const root = process.argv[2];
// What stands before a tool that can run code of the project.
const { wrap = [], /* a person said yes to running its build scripts */ rust = false } = JSON.parse(process.argv[3] ?? "{}");
const SKIP = new Set(["node_modules", "target", "dist", "build", "out", "vendor", "venv", ".venv", "env", "site-packages", "__pycache__", "Library", "Temp", "obj", "bin", "coverage", "third_party"]);
const BIGGEST = 1024 * 1024;
const MOST_FILES = 20000;

// group: names are only matched between languages that can call each other.
const LANGUAGES = {
  javascript: { ext: ["js", "jsx", "mjs", "cjs"], group: "js" }, typescript: { ext: ["ts", "mts", "cts"], group: "js" }, tsx: { ext: ["tsx"], group: "js" },
  python: { ext: ["py"] }, rust: { ext: ["rs"] }, go: { ext: ["go"] }, java: { ext: ["java"], group: "jvm" }, kotlin: { ext: ["kt", "kts"], group: "jvm" }, scala: { ext: ["scala"], group: "jvm" },
  c: { ext: ["c"], group: "c" }, cpp: { ext: ["cpp", "cc", "cxx", "h", "hpp", "hh"], group: "c" }, c_sharp: { ext: ["cs"] },
  php: { ext: ["php"] }, ruby: { ext: ["rb"] }, swift: { ext: ["swift"] }, dart: { ext: ["dart"] }, lua: { ext: ["lua"] }, bash: { ext: ["sh", "bash"] },
};
const SHOWN = { c_sharp: "C#", cpp: "C++", c: "C", tsx: "TypeScript", typescript: "TypeScript", javascript: "JavaScript", php: "PHP" };
const byExt = new Map(Object.entries(LANGUAGES).flatMap(([name, l]) => l.ext.map((e) => [e, name])));

const FUNCTIONS = new Set(["function_declaration", "generator_function_declaration", "method_definition", "function_definition", "function_item", "macro_definition", "method_declaration",
  "constructor_declaration", "destructor_declaration", "operator_declaration", "property_declaration", "method", "singleton_method", "init_declaration", "function_signature", "method_signature", "function_definition_statement", "local_function_definition_statement"]);
const HOLDERS = new Set(["class_declaration", "abstract_class_declaration", "class", "class_definition", "internal_module", "impl_item", "trait_item", "mod_item", "interface_declaration", "enum_declaration", "record_declaration",
  "struct_declaration", "class_specifier", "struct_specifier", "namespace_definition", "trait_declaration", "module", "object_declaration", "object_definition", "trait_definition", "protocol_declaration", "mixin_declaration", "extension_declaration"]);
const HAS_BODY = /arrow_function|^function$|function_expression|generator_function/;

function files() {
  const out = [];
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!existsSync(path.join(p, "pyvenv.cfg"))) walk(p); }
      else if (e.isFile() && byExt.has(e.name.split(".").pop()) && !/\.(min|d)\.\w+$/.test(e.name) && statSync(p).size <= BIGGEST) out.push(path.relative(root, p));
    }
  })(root);
  return out.sort();
}
/** Leaves out what git ignores. Outside git, everything counts. */
async function notIgnored(all) {
  // A project's own git settings could name a program to run here.
  const listed = await run("git", ["-c", "core.fsmonitor=false", "-C", root, "ls-files", "-coz", "--exclude-standard"], { maxBuffer: 1024 ** 3 }).then((r) => new Set(r.stdout.split("\0")), () => null);
  return listed?.size > 1 ? all.filter((f) => listed.has(f)) : all;
}

const simple = (text) => text.replace(/<[\s\S]*$/, "").replace(/\s+/g, "").replace(/^[&*]+/, "");
function nameOf(node) {
  if (node.type === "impl_item") return simple(node.childForFieldName("type")?.text ?? "");
  let n = node.childForFieldName("name");
  if (!n && node.childForFieldName("declarator")) {
    // C and C++: the name is at the bottom of pointers, references and parameters.
    n = node.childForFieldName("declarator");
    while (n.childForFieldName("declarator") || n.type === "reference_declarator") n = n.childForFieldName("declarator") ?? n.namedChild(0);
  }
  n ??= node.namedChildren.find((c) => /identifier$|^constant$|^word$|^name$/.test(c.type)) ?? (node.type === "method_signature" ? node.namedChildren.map((c) => c.childForFieldName("name")).find(Boolean) : null);
  if (!n) return node.type === "init_declaration" ? "init" : "";
  return simple(n.text).replaceAll("::", ".").replaceAll(":", ".");
}
/** The node that holds a function's whole text, and its name; or null. */
function functionAt(node) {
  if (FUNCTIONS.has(node.type)) {
    if (node.type === "property_declaration" && !/accessor|getter|=>/.test(node.toString() + node.text.slice(0, 200))) return null;
    if (/_signature$/.test(node.type)) { // Dart: the body stands beside it. Without one it is only announced.
      const body = node.nextNamedSibling;
      return body?.type === "function_body" ? { name: nameOf(node), last: body } : null;
    }
    if (["class", "module"].includes(node.type)) return null;
    let name = nameOf(node);
    if (node.type === "method_declaration" && node.childForFieldName("receiver")) name = `${/(\w+)(?:\[.*\])?\s*\)$/.exec(node.childForFieldName("receiver").text)?.[1] ?? ""}.${name}`;
    return name ? { name } : null;
  }
  if (/^(variable_declarator|public_field_definition|field_definition|pair|assignment_expression)$/.test(node.type)) {
    const value = node.childForFieldName("value") ?? node.childForFieldName("right");
    const name = node.childForFieldName("name") ?? node.childForFieldName("property") ?? node.childForFieldName("key") ?? node.childForFieldName("left");
    if (value && name && HAS_BODY.test(value.type) && /^[\w$.#]+$/.test(name.text)) return { name: name.text.replace(/^module\.exports\./, "").replace(/^exports\./, "") };
  }
  return null;
}
const lastPart = (name) => name.replace(/\(\d+\)$/, "").split(".").pop();
const HARMLESS = /^#!?\[\s*(inline|allow|must_use|derive|cfg|doc|deny|warn|cold)/;
function isEntry(node, name, holder, lang) {
  const last = lastPart(name);
  if (/^(main|init|setUp|tearDown|constructor)$|^__\w+__$|^test/i.test(last) || node.type === "constructor_declaration" || node.type === "init_declaration") return true;
  if (node.parent?.type === "decorated_definition" || node.namedChildren.some((c) => /annotation|attribute_list|modifiers/.test(c.type) && /@|\[/.test(c.text) && !/@Override\b|override/.test(c.text))) return true;
  if (/^export default|^export async function (GET|POST|PUT|PATCH|DELETE)|^export function (GET|POST|PUT|PATCH|DELETE)/.test(node.parent?.text.slice(0, 60) ?? "")) return true;
  if (lang === "rust") {
    if (holder?.type === "impl_item" && holder.childForFieldName("trait")) return true; // called through the trait
    for (let s = node.previousNamedSibling; s && /attribute_item|line_comment|block_comment/.test(s.type); s = s.previousNamedSibling) if (s.type === "attribute_item" && !HARMLESS.test(s.text)) return true;
  }
  return false;
}

await Parser.init();
const wasms = path.join(path.dirname(require.resolve("tree-sitter-wasms/package.json")), "out");
const grammars = new Map();
// The Lua grammar of that collection breaks after its first file, and the one for Bash on some scripts.
const OWN = { lua: "@tree-sitter-grammars/tree-sitter-lua/tree-sitter-lua.wasm", bash: "tree-sitter-bash/tree-sitter-bash.wasm" };
const wasm = (name) => (OWN[name] ? require.resolve(OWN[name]) : path.join(wasms, `tree-sitter-${name}.wasm`));
const grammar = async (name) => grammars.get(name) ?? grammars.set(name, await Language.load(wasm(name))).get(name);

const pieces = [];
const seen = []; // for each file: its functions by place, its rest, and the names it mentions
const counts = new Map();
const parser = new Parser();
const list = await notIgnored(files());
if (list.length > MOST_FILES) { console.error(`${root} has ${list.length} code files, more than the ${MOST_FILES} this can read. Choose a smaller folder.`); process.exit(2); }

for (const file of list) {
  const lang = byExt.get(file.split(".").pop());
  const text = readFileSync(path.join(root, file), "utf8");
  if (text.includes("\0") || !text.trim()) continue;
  if (text.length > 20000 && text.length / text.split("\n").length > 300) continue; // bundled or squeezed together: nobody wrote it like that
  parser.setLanguage(await grammar(lang));
  const tree = parser.parse(text);
  const shown = SHOWN[lang] ?? lang[0].toUpperCase() + lang.slice(1);
  counts.set(shown, (counts.get(shown) ?? 0) + 1);
  const own = [];
  const mentions = [];
  const used = new Map();
  // Walks with a list of its own: generated code can nest deeper than the stack.
  const todo = [{ node: tree.rootNode, holders: [], holder: null, inside: null }];
  while (todo.length) {
    const { node, holders, holder, inside } = todo.pop();
    let within = inside;
    let names = holders;
    let held = holder;
    if (!inside) {
      const f = functionAt(node);
      if (f) {
        // One name each, also for overloads and names defined twice.
        let name = [...holders, f.name].join(".");
        const n = (used.get(name) ?? 0) + 1;
        used.set(name, n);
        if (n > 1) name = `${name}(${n})`;
        const first = node.parent?.type === "decorated_definition" ? node.parent : node;
        const last = f.last ?? node;
        within = { from: first.startIndex, to: last.endIndex, start: first.startPosition, end: last.endPosition, index: pieces.length };
        own.push(within);
        pieces.push({ name, file, kind: "function", entryPoint: isEntry(node, name, holder, lang), code: text.slice(within.from, within.to) });
        if (f.last) todo.push({ node: f.last, holders, holder, inside: within });
      } else if (HOLDERS.has(node.type)) {
        const name = nameOf(node);
        // C# and C++ name their namespaces everywhere; the class is what tells functions apart.
        if (name && node.isNamed && !(node.type === "namespace_definition" && lang === "cpp")) names = [...holders, name];
        held = node;
      } else if (node.type === "function_body" && own.at(-1)?.to === node.endIndex) continue; // Dart: already read with its signature
    }
    if (node.childCount === 0 && /identifier|^constant$|^word$|^name$|^command_name$/.test(node.type)) {
      let p = node.parent;
      // The callee: f(...) or a.b.f(...)
      let top = node;
      while (p && /member|field_expression|attribute|selector|navigation|scoped|qualified|command_name|dot_index|method_index|generic_function/.test(p.type) && p.endIndex === top.endIndex) { top = p; p = p.parent; }
      const called = !!p && /call|invocation|creation|^command$|new_expression|macro/.test(p.type) && !/argument/.test(p.type) && (p.startIndex === top.startIndex || /new|creation|call$|method_invocation/.test(p.type));
      mentions.push({ name: node.text, called, plain: top === node, inside: within });
    }
    for (let i = node.childCount - 1; i >= 0; i--) { const c = node.child(i); if (c) todo.push({ node: c, holders: names, holder: held, inside: within }); }
  }
  let rest = "";
  let at = 0;
  for (const f of [...own].sort((a, b) => a.from - b.from)) { rest += text.slice(at, f.from); at = Math.max(at, f.to); }
  rest += text.slice(at);
  const restIndex = pieces.length;
  pieces.push({ name: "(rest of file)", file, kind: "rest of file", entryPoint: false, code: rest });
  seen.push({ file, own, restIndex, mentions, group: LANGUAGES[lang].group ?? lang });
  tree.delete();
}
if (!pieces.length) { console.error(`${root} has no code in a language this can read: ${[...new Set(Object.keys(LANGUAGES).map((l) => SHOWN[l] ?? l))].join(", ")}`); process.exit(2); }

// ---- links ----

const links = new Map();
const link = (from, to, by) => { if (from !== to) links.set(`${from}>${to}`, [from, to, by]); };
const byFile = new Map(seen.map((s) => [s.file, s]));
const notes = [];

/** The parts of a SCIP index that are needed: where each symbol is defined and used. */
function readScip(bytes) {
  let at = 0;
  const varint = () => { let r = 0, m = 1; for (;;) { const b = bytes[at++]; r += (b & 127) * m; if (b < 128) return r; m *= 128; } };
  const fields = (end, on) => {
    while (at < end) {
      const tag = varint(); const [field, wire] = [tag >>> 3, tag & 7];
      if (wire === 0) on(field, varint(), 0);
      else if (wire === 2) { const stop = varint() + at; on(field, null, stop); at = stop; }
      else at += wire === 1 ? 8 : 4;
    }
  };
  const str = (stop) => bytes.toString("utf8", at, stop);
  const documents = [];
  fields(bytes.length, (field, _, stop) => {
    if (field !== 2) return;
    const doc = { path: "", occurrences: [] };
    fields(stop, (f, _v, s) => {
      if (f === 1) doc.path = str(s);
      if (f !== 2) return;
      const o = { line: -1, column: 0, symbol: "", defines: false };
      fields(s, (g, value, e) => {
        if (g === 1) { if (e) { o.line = varint(); o.column = varint(); } }
        else if (g === 2) o.symbol = str(e);
        else if (g === 3) o.defines = (value & 1) === 1;
        else if ((g === 8 || g === 9) && e) { o.line = 0; fields(e, (h, v) => { if (h === 1) o.line = v; if (h === 2) o.column = v; }); } // newer indexes name their parts
      });
      if (o.line >= 0 && o.symbol && !o.symbol.startsWith("local ")) doc.occurrences.push(o);
    });
    documents.push(doc);
  });
  return documents;
}

/** Folders with this file, no deeper than two, and none inside another. */
function placesWith(name) {
  const found = [];
  (function walk(dir, depth) {
    if (existsSync(path.join(root, dir, name))) return void found.push(dir);
    if (depth < 2) for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1);
  })("", 0);
  return found;
}
const has = (...ext) => seen.some((s) => ext.includes(s.file.split(".").pop()));
const bin = (name) => { const dir = path.dirname(require.resolve(`@sourcegraph/${name}/package.json`)); const b = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).bin; return path.join(dir, typeof b === "string" ? b : Object.values(b)[0]); };
const TOOLS = [
  { by: "rust-analyzer", when: () => rust && has("rs"), at: () => placesWith("Cargo.toml"), cmd: (dir, out) => ((all) => [all[0], all.slice(1)])([...wrap, "rust-analyzer", "scip", dir, "--output", out]) },
  { by: "scip-typescript", when: () => has("ts", "tsx"), at: () => placesWith("tsconfig.json"), cmd: (dir, out) => [process.execPath, ["--max-old-space-size=4096", bin("scip-typescript"), "index", "--cwd", dir, "--output", out, "--no-progress-bar"]] },
  { by: "scip-python", when: () => has("py"), at: () => [""], cmd: (dir, out) => [process.execPath, ["--max-old-space-size=4096", bin("scip-python"), "index", ".", "--project-name", "p", "--project-version", "0", "--output", out, "--quiet"]] },
];
const temp = await mkdtemp(path.join(tmpdir(), "codeledger-links-"));
const exact = new Set();
if (!rust && has("rs") && placesWith("Cargo.toml").length) notes.push("Links in Rust are matched by name, because exact ones need the project's build scripts to run. If you trust this code, click Update code list to allow that");
try {
  await Promise.all(TOOLS.filter((t) => t.when()).flatMap((t) => t.at().map(async (place, i) => {
    const out = path.join(temp, `${t.by}-${i}.scip`);
    const dir = path.join(root, place);
    const [program, args] = t.cmd(dir, out);
    try {
      await run(program, args, { cwd: dir, maxBuffer: 1024 ** 3, timeout: 4 * 60_000, killSignal: "SIGKILL" });
      const documents = readScip(readFileSync(out)).map((d) => ({ ...d, seen: byFile.get(path.join(place, d.path)) })).filter((d) => d.seen);
      const pieceAt = (s, o) => s.own.find((f) => (o.line > f.start.row || (o.line === f.start.row && o.column >= f.start.column)) && (o.line < f.end.row || (o.line === f.end.row && o.column < f.end.column)))?.index ?? s.restIndex;
      const home = new Map();
      for (const d of documents) for (const o of d.occurrences) if (o.defines && !home.has(o.symbol)) home.set(o.symbol, pieceAt(d.seen, o));
      for (const d of documents) {
        exact.add(d.seen.file);
        for (const o of d.occurrences) if (!o.defines && home.has(o.symbol)) link(pieceAt(d.seen, o), home.get(o.symbol), t.by);
      }
      if (!documents.length) notes.push(`${t.by} found nothing in ${place || "the project"}, so links there are matched by name`);
    } catch (e) {
      notes.push(`${t.by} didn't work in ${place || "the project"}, so links there are matched by name: ${(/^error.*/m.exec(e.stderr)?.[0] ?? String(e.stderr || e.message).trim().split("\n").pop()).slice(0, 200)}`);
    }
  })));
} finally {
  await rm(temp, { recursive: true, force: true });
}

const named = new Map();
for (const s of seen) for (const f of s.own) { const key = `${s.group} ${lastPart(pieces[f.index].name)}`; named.set(key, [...(named.get(key) ?? []), { index: f.index, file: s.file }]); }
for (const s of seen) {
  if (exact.has(s.file)) continue;
  for (const m of s.mentions) {
    const all = named.get(`${s.group} ${m.name}`);
    if (!all) continue;
    const here = all.filter((c) => c.file === s.file);
    // ponytail: by name only. A name that more than five files define says nothing, and one that isn't called must be unmistakable.
    const to = here.length && (m.plain || all.length === here.length) ? here : m.called ? all : m.plain && all.length === 1 ? all : [];
    if (to.length <= 5) for (const c of to) link(m.inside?.index ?? s.restIndex, c.index, "name");
  }
}

// ---- web addresses: a page asks for `/forms/${id}/review`, and the server answers that in review() ----

// ponytail: the common ways only (axum, Express, Go, Flask and FastAPI). Other frameworks need a line of their own here.
const VERB = "get|post|put|delete|patch|any|all";
const wild = (s) => /[*:{<]/.test(s);
const segments = (address) => address.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "*").split(/[?#]/)[0].split("/").filter(Boolean).map((s) => (/^\{?\*\w|^\{\w+:path\}|^\*\*?$/.test(s) && !/^\*$/.test(s) ? "**" : wild(s) ? "*" : s));
const closing = (text, from) => { let depth = 1, i = from; for (; i < text.length && depth; i++) depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0; return text.slice(from, i); };
const groupOf = new Map();
for (const s of seen) { groupOf.set(s.restIndex, s.group); for (const f of s.own) groupOf.set(f.index, s.group); }
const handler = (piece, written) => {
  const parts = written.replace(/[:.]+$/, "").split(/::|\./), all = named.get(`${groupOf.get(piece)} ${parts.at(-1)}`) ?? [];
  const best = [all.filter((c) => parts.length > 1 && c.file.includes(parts.at(-2))), all.filter((c) => c.file === pieces[piece].file), all].find((l) => l.length === 1);
  return best?.[0].index;
};
const routes = [];
pieces.forEach((p, i) => {
  const add = (verb, address, to) => { const parts = segments(address); if (to !== undefined && parts.length && !parts.includes("**")) routes.push({ verb: /any|all|route/.test(verb) ? "" : verb, address, parts, to }); };
  for (const m of p.code.matchAll(/\.route\(\s*["'](\/[^"']*)["']\s*,/g)) for (const h of closing(p.code, m.index + m[0].length).matchAll(new RegExp(`\\b(${VERB})\\(\\s*([A-Za-z_][\\w:.]*)`, "g"))) add(h[1], m[1], handler(i, h[2]));
  for (const m of p.code.matchAll(new RegExp(`\\b(?:\\w*[aA]pp|\\w*[rR]outer|server)\\.(${VERB})\\(\\s*["'\`](/[^"'\`]*)["'\`]\\s*,`, "g"))) { const last = /([A-Za-z_$][\w$.]*)\s*\)$/.exec(closing(p.code, m.index + m[0].length)); if (last) add(m[1], m[2], handler(i, last[1])); }
  for (const m of p.code.matchAll(/\bHandleFunc\(\s*"(?:([A-Z]+) )?(\/[^"]*)"\s*,\s*([\w.]+)/g)) add(m[1]?.toLowerCase() ?? "any", m[2], handler(i, m[3]));
  if (p.kind === "function" && p.file.endsWith(".py")) for (const m of p.code.matchAll(/^\s*@[\w.]+\.(route|get|post|put|delete|patch)\(\s*["'](\/[^"']*)["']/gm)) add(m[1], m[2], i);
});
/** How well they fit, from the end, since either side may leave out what stands in front, such as /api/v1. */
const fit = (route, asked) => {
  let score = 0, same = 0;
  for (let i = 1; i <= Math.min(route.length, asked.length); i++) {
    const [r, a] = [route.at(-i), asked.at(-i)];
    if (r === a && r !== "*") { same++; score += 10; } else if (r !== "*" && a !== "*") return 0; else if (r !== a) score--;
  }
  return same ? score - Math.abs(route.length - asked.length) : 0;
};
if (routes.length) pieces.forEach((p, i) => {
  for (const m of p.code.matchAll(/(?<![@\w$.])([\w$.]+)\(\s*(?:["'](GET|POST|PUT|DELETE|PATCH)["']\s*,\s*)?(?:"(\/[^"\n]*)"|'(\/[^'\n]*)'|`(\/(?:\$\{(?:[^{}]|\{[^{}]*\})*\}|[^`$]|\$)*)`)/g)) {
    const callee = m[1].split(".").at(-1);
    if (!/fetch|api|json|request|axios|http|ajax|^(get|post|put|patch|delete|del)$/i.test(callee)) continue;
    const after = p.code.slice(m.index + m[0].length, m.index + m[0].length + 400).split(";")[0];
    const address = (m[3] ?? m[4] ?? m[5]) + (/^\s*\+/.test(after) && /\/["']$/.test(m[0]) ? "*" : "");
    const said = /\bmethod:\s*(?:["'](\w+)["'])?/.exec(after);
    const verb = (m[2] ?? said?.[1] ?? (said ? "" : new RegExp(`^(${VERB})$`).test(callee) ? callee : "get")).toLowerCase();
    const scored = routes.map((r) => ({ ...r, score: r.to === i ? 0 : fit(r.parts, segments(address)) })).filter((r) => r.score > 0);
    // Without a word on the method it is most likely a GET, but a helper may well send something else.
    const right = scored.filter((r) => !r.verb || !verb || r.verb === verb), from = right.length || m[2] || said?.[1] ? right : scored;
    const top = Math.max(...from.map((r) => r.score)), best = from.filter((r) => r.score === top);
    if (new Set(best.map((r) => r.to)).size <= 3) for (const r of best) link(i, r.to, `web ${r.verb.toUpperCase() || "ANY"} ${r.address}`);
  }
});

const byName = seen.filter((s) => !exact.has(s.file)).length;
process.stdout.write(JSON.stringify({
  pieces, links: [...links.values()], notes, languages: [...counts].sort((a, b) => b[1] - a[1]).map(([l]) => l), files: seen.length, byName,
}));
