import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import install from "./install.json" with { type: "json" };

// Paseo runs a plugin from a bundle and doesn't say where its folder is, but DuckDB and the scanner are files in it.
// It also builds in <plugins>/.staging/<x>/... and then moves that to <plugins>/<plugin id>/<y>/..., so the folder
// that was noted while building is gone. The mark that was left in it says which one it became.
export function findPluginDir({ id, dir }: { id: string; dir: string }): string {
  const isIt = (d: string) => { try { return JSON.parse(readFileSync(path.join(d, "server/install.json"), "utf8")).id === id; } catch { return false; } };
  if (isIt(dir)) return dir;
  const [root, rest] = dir.split(`${path.sep}.staging${path.sep}`);
  if (root && rest) {
    const inside = rest.split(path.sep).slice(1).join(path.sep);
    const list = (d: string) => { try { return readdirSync(d).map((n) => path.join(d, n)); } catch { return []; } };
    const found = list(root).flatMap(list).map((d) => path.join(d, inside)).find(isIt);
    if (found) return found;
  }
  throw new Error(`CodeLedger can't find its own folder (it was ${dir}). Install it again, or run npm install if this is your own copy.`);
}

export const pluginDir = findPluginDir(install);
