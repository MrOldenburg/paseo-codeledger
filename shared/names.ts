/** What people see. */
export const APP = "CodeLedger";
/** In an agent's metadata: true when the person turned the lookup off for that chat. */
export const OFF = "codeledger.off";

/** Function names as people and agents write them: Talk.Own, StoryModel.Lean(), receipt(). Not PlayTest.cs. Paseo refuses a group that repeats without a limit, and then the whole plugin doesn't load. */
export const NAME = /\b[A-Z]\w{0,60}(?:\.[A-Z]\w{0,60}){1,3}\b|\b[A-Za-z_]\w{0,60}\(\)/;

/** A picture is fetched as soon as it is shown. Text in somebody's code could talk a model into writing one whose address carries
 *  code away, so none is ever shown: an invisible space keeps it text. */
export const noPictures = (markdown: string) => markdown.replace(/!(?=\[)/g, "!\u200b").replace(/<(?=\s*(?:img|image|picture|source|video|audio|track|iframe|object|embed|link|svg|style|script|body|table|input)\b)/gi, "<\u200b");
/** Code to be shown as it is. Its fence is longer than any in it, so nothing gets out. */
export function fenced(code: string, language = "") {
  const fence = "~".repeat(Math.max(3, ...(code.match(/~+/g) ?? []).map((m) => m.length)) + 1);
  return `${fence}${language}\n${code}\n${fence}`;
}
/** Paseo makes no links of words in `code`, so names of functions lose their backticks. Blocks of code stay as they are. */
export function linkable(markdown: string) {
  const whole = new RegExp(`^(?:${NAME.source}|fn_\\d+)$`);
  let inBlock = false;
  return noPictures(markdown).split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { inBlock = !inBlock; return line; }
    return inBlock ? line : line.replace(/(?<!`)`([^`]+)`(?!`)/g, (code, name: string) => (whole.test(name) ? name : code));
  }).join("\n");
}

/** Whether a function in the database is the one somebody means: its whole name or the end of it, whatever its parameters. */
export function isNamed(full: string, said: string) {
  const bare = (s: string) => s.replace(/\(.*$/s, "");
  const [a, b] = [bare(full), bare(said)];
  return a === b || a.endsWith(`.${b}`);
}

const sentences = (text: string) => text.trim().split(/(?<=[.!?])\s+(?=[A-Z`"])/);
/** The first sentence of what a function does, for a list. */
export const inShort = (text: string) => sentences(explained(text)?.what ?? "")[0] ?? "";

/** An explanation in its three parts. The first sentence stands alone, and warnings become a list, also in texts written as one paragraph. Null when it has no such parts. */
export function explained(text: string) {
  const m = /\*\*What:\*\*([^]*?)\*\*Why:\*\*([^]*?)\*\*Watch out:\*\*([^]*)$/.exec(text);
  if (!m) return null;
  const [what, why, watch] = m.slice(1).map((t) => t!.trim()) as [string, string, string];
  const [lead, ...rest] = sentences(what);
  const list = /^[-*] /m.test(watch) || sentences(watch).length < 2 ? watch : sentences(watch).map((t) => `- ${t}`).join("\n");
  return { what: /\n/.test(what) ? what : [lead, rest.join(" ")].filter(Boolean).join("\n\n"), why, watch: /^(- )?(nothing( special)?|none)\.?$/i.test(watch) ? null : list };
}

/** "2 hours ago". A date once it is more than a week. */
export function ago(at: number, now = Date.now()) {
  const minutes = Math.round((now - at) / 60_000), some = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (minutes < 1) return "just now";
  if (minutes < 60) return some(minutes, "minute");
  if (minutes < 60 * 24) return some(Math.floor(minutes / 60), "hour");
  if (minutes < 60 * 24 * 8) return some(Math.floor(minutes / 60 / 24), "day");
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Why notes by this model wouldn't stay on this PC, or null when they do. */
export function leavesPc(url: string, model: string) {
  const host = /^(?:https?:\/\/)?(\[[^\]]*\]|[^/:?#\\]+)(?=[:/?#\\]|$)/i.exec(url.trim())?.[1] ?? "";
  if (url.includes("@") || (host && !/^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i.test(host))) return `${host || "This address"} is not this PC. All code that gets notes is sent there. Use it only if that computer is yours, or if you trust whoever runs it with your code.`;
  // Ollama names them so: gpt-oss:120b-cloud, or kimi-k2.6:cloud.
  return /[:-]cloud$/i.test(model.trim()) ? `${model.trim()} looks like a cloud model. The server on this PC passes your code on to its provider, which may have limits or cost money.` : null;
}
