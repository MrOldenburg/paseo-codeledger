import path from "node:path";

export const inside = (a: string, b: string) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);

/**
 * Whether the project somebody opened may be added without asking. Not a plain folder, which may be a home folder or hold
 * all projects, nor one with other projects in it, nor one that was removed here before.
 */
export const mayAdd = (folder: string, git: boolean, others: string[], removed: Iterable<string>) =>
  git && ![...removed].includes(folder) && !others.some((o) => o !== folder && inside(o, folder));
