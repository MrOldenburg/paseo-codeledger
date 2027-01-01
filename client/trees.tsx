import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { browseCode, listDocuments, listThreads, readFunction, readThread, type Step } from "../shared/job";
import { ago } from "../shared/names";
import type { Show } from "./ledger";
import { type Model, NAMES, SAYS } from "./job";
import { Spot } from "./pane";

type Theme = PluginSurfaceProps["theme"];
type Shared = { theme: Theme; show: Show };
/** The project somebody is in. */
export type Project = { id: number; name: string; folder?: string };
/** Goes to Jobs, set to document this part of a project. */
export type Explain = (project: number, path: string) => void;
const MARK: Record<string, string> = { passed: "✓ ", approved: "✓ ", failed: "✕ ", rejected: "✕ ", "failed, as it should": "✓ ", "passed already, it guards": "✓ " };

/** One line of a tree. What is inside is only made, and so only fetched, once it is opened. */
export function Branch({ theme, title, result, first = false, children }: { theme: Theme; title: string; result?: string; first?: boolean; children?: () => ReactNode }) {
  const [open, setOpen] = useState(first);
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityLabel={[title, result].filter(Boolean).join(" ")} accessibilityState={{ expanded: open, disabled: !children }} disabled={!children} onPress={() => setOpen(!open)} style={{ flexDirection: "row", gap: 8, paddingVertical: 5 }}>
        <Text style={{ color: theme.colors.foregroundMuted, width: 12 }}>{children ? (open ? "▾" : "▸") : "·"}</Text>
        <Text style={{ color: theme.colors.foreground, flexShrink: 1 }} numberOfLines={open ? undefined : 2}>
          {title}
          {result ? <Text style={{ color: theme.colors.foregroundMuted }}>  {MARK[result]}{result}</Text> : null}
        </Text>
      </Pressable>
      {open && children ? <View style={{ marginLeft: 5, paddingLeft: 14, borderLeftWidth: 1, borderColor: theme.colors.border }}>{children()}</View> : null}
    </View>
  );
}
/** One line that opens something: its name, what it is, and a small fact at the right. */
export function Leaf({ theme, name, says, detail, onPress }: { theme: Theme; name: string; says?: string; detail?: string; onPress?: () => void }) {
  return (
    <Pressable accessibilityRole="link" disabled={!onPress} onPress={onPress} style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 7, paddingHorizontal: 8, marginHorizontal: -8, borderRadius: 6, backgroundColor: s.pressed || (s as { hovered?: boolean }).hovered ? theme.colors.surface2 : "transparent" })}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground }}>{name}</Text>
        {says ? <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{says.replaceAll("`", "")}</Text> : null}
      </View>
      {detail ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{detail}</Text> : null}
      {onPress ? <Text style={{ color: theme.colors.foregroundMuted }}>›</Text> : null}
    </Pressable>
  );
}
const Note = ({ theme, children }: { theme: Theme; children: ReactNode }) => <Text style={{ color: theme.colors.foregroundMuted, paddingVertical: 4 }}>{children}</Text>;

/** What was written for a project, or for all, newest first. Coding jobs are from before they were removed. */
export function JobList({ theme, here, show, without }: Shared & { here?: Project; /** Shown above it already. */ without: number[] }) {
  const { data, error } = useJobs();
  if (!data) return <Note theme={theme}>{error?.message ?? "Loading..."}</Note>;
  const own = data.filter((j) => (!here || j.project === here.name) && !without.includes(j.id));
  const notes = own.filter((j) => j.kind === "explain"), builds = own.filter((j) => j.kind !== "explain"), done = notes.filter((j) => j.stage === "done").length;
  const list = (all: typeof own) => <View>{all.map((j) => <Leaf key={j.id} theme={theme} name={j.title || shorten(j.task)} says={[here ? null : j.project, j.stage === "stopped" && j.kind === "explain" ? "No usable note, or stopped" : SAYS[j.stage] ?? j.stage].filter(Boolean).join(" · ")} detail={ago(j.at)} onPress={() => show({ kind: "job", job: j.id })} />)}</View>;
  return (
    <View style={{ gap: 8 }}>
      {own.length ? null : <Note theme={theme}>None yet.</Note>}
      {notes.length ? <Text style={{ color: theme.colors.foregroundMuted }}>{done} done{notes.length > done ? `, ${notes.length - done} stopped or didn't work out. Their functions keep the note they had. Those without any are counted on Home, where you can have them tried again.` : ""}</Text> : null}
      {list(notes.slice(0, 50))}{notes.length > 50 ? <Note theme={theme}>and {notes.length - 50} older</Note> : null}
      {builds.length ? <Branch theme={theme} title="Old coding jobs" result={`${builds.length}`}>{() => list(builds)}</Branch> : null}
    </View>
  );
}

/** One job on its own: what was asked, how it went, and what it changed. */
export function JobCard({ theme, job, show, openAgent }: Shared & { job: number; openAgent?: (agentId: string) => void }) {
  const j = useJobs().data?.find((x) => x.id === job);
  if (!j) return <Note theme={theme}>Loading...</Note>;
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 20 }}>{j.title || shorten(j.task)}</Text>
      <Thread theme={theme} job={job} task={j.task} about={`Job ${job} · ${SAYS[j.stage] ?? j.stage} · ${NAMES[j.model as Model] ?? j.model}`} show={show} openAgent={openAgent} />
    </View>
  );
}
export function useJobs() {
  const list = useRpc(listThreads);
  return useQuery({ queryKey: ["codeledger", "threads"], queryFn: () => list({}), refetchInterval: 5000 });
}

/** The first sentence, or as much of it as fits a line. */
export const shorten = (text: string) => { const s = /^.*?[.!?](?=\s|$)/s.exec(text)?.[0] ?? text; return s.length > 90 ? `${s.slice(0, 88)}…` : s; };

function Thread({ theme, job, task, about, show, openAgent }: Shared & { job: number; task: string; about: string; openAgent?: (agentId: string) => void }) {
  const read = useRpc(readThread);
  const { data: t, error } = useQuery({ queryKey: ["codeledger", "thread", job], queryFn: () => read({ job }), refetchInterval: 5000 });
  if (!t) return <Note theme={theme}>{error?.message ?? "Loading..."}</Note>;
  const step = (s: Step) => (
    <Branch key={s.id} theme={theme} title={s.title} result={s.result}>
      {s.detail ? () => <Note theme={theme}>{s.detail}</Note> : undefined}
    </Branch>
  );
  const group = (title: string, steps: Step[], open = false) => (steps.length ? <Branch theme={theme} title={title} result={`${steps.length}`} first={open}>{() => steps.map(step)}</Branch> : null);
  return (
    <View>
      <Note theme={theme}>{about}</Note>
      {t.documents.length ? <Leaf theme={theme} name="Open the document" onPress={() => show({ kind: "document", job })} /> : null}
      {t.agentId && openAgent ? <Leaf theme={theme} name="Open the agent's chat" onPress={() => openAgent(t.agentId!)} /> : null}
      <Branch theme={theme} title="What was asked">{() => <Note theme={theme}>{task}</Note>}</Branch>
      {t.scopes.map(step)}
      {group("Tests before the build", t.before, true)}
      {group("Earlier test runs, sent back", t.sentBack)}
      {group("Subagents", t.subagents)}
      {t.builds.map((b) => (
        <Branch key={b.id} theme={theme} title={b.title} result={b.runs.length ? (b.runs.every((r) => r.result === "passed") ? "passed" : "not passed") : "not checked"} first>
          {() => (
            <>
              <Branch theme={theme} title="Build report">{() => <Note theme={theme}>{b.detail}</Note>}</Branch>
              {b.runs.map(step)}
              {group("Earlier tests on this code", b.old, true)}
              {b.functions.length ? (
                <Branch theme={theme} title="Functions it changed" result={`${b.functions.length}`} first>
                  {() => b.functions.map((f) => <Leaf key={f.id} theme={theme} name={f.name} onPress={() => show({ kind: "function", id: f.id })} />)}
                </Branch>
              ) : null}
            </>
          )}
        </Branch>
      ))}
      {t.documents.map(step)}
    </View>
  );
}

/** The code of a project: its folders, files and functions, and the documents about them. */
export function CodePanel({ theme, project, show, explain, reveal }: Shared & { project: Project; explain: Explain; reveal?: number }) {
  const read = useRpc(readFunction), list = useRpc(listDocuments);
  // Where the function to go to is, so that the tree opens there.
  const goal = useQuery({ queryKey: ["codeledger", "function", reveal], queryFn: () => read({ id: reveal! }), enabled: reveal !== undefined }).data;
  const documents = (useQuery({ queryKey: ["codeledger", "documents"], queryFn: () => list({}) }).data ?? []).filter((d) => d.project === project.id);
  const here = goal?.projectId === project.id ? goal : undefined, loose = documents.filter((d) => !d.files.length);
  return (
    <View key={here ? `code ${here.id}` : "code"} style={{ gap: 12 }}>
      <Files theme={theme} project={project.id} documents={documents} show={show} explain={explain} goal={here} />
      {loose.length ? <Branch theme={theme} title="Other documents" result={`${loose.length}`}>{() => loose.map((d) => <Doc key={d.job} theme={theme} d={d} show={show} />)}</Branch> : null}
    </View>
  );
}
type Documents = { job: number; title: string; approved: boolean; at: number; files: string[] }[];
const Doc = ({ theme, d, show }: Shared & { d: Documents[number] }) => <Leaf theme={theme} name={d.title} says={d.approved ? "Document" : "Document, not approved yet"} detail={ago(d.at)} onPress={() => show({ kind: "document", job: d.job })} />;

type Rows = { id: number; name: string; detail: string; n?: number; missing?: number }[];
export function Level({ theme, project, file, children }: { theme: Theme; project?: number; file?: string; children: (rows: Rows) => ReactNode }) {
  const browse = useRpc(browseCode);
  const { data, error } = useQuery({ queryKey: ["codeledger", "browse", project, file], queryFn: () => browse({ project, file }) });
  if (!data) return <Note theme={theme}>{error?.message ?? "Loading..."}</Note>;
  return data.length ? <View>{children(data)}</View> : <Note theme={theme}>Nothing scanned yet. Scan a project under Settings.</Note>;
}

function byFolder(files: Rows) {
  const folders = new Map<string, Rows>(); // Map.groupBy is too new for the phone app
  for (const f of files) {
    const folder = f.name.split("/").slice(0, -1).join("/");
    folders.set(folder, [...(folders.get(folder) ?? []), f]);
  }
  // What all of them start with says nothing.
  const parts = [...folders.keys()].map((f) => f.split("/"));
  let same = 0;
  while (parts.length > 1 && parts.every((p) => p.length > same + 1 && p[same] === parts[0]![same])) same++;
  return [...folders].map(([folder, own]) => ({ folder, title: folder.split("/").slice(same).join("/") || "Top folder", own }));
}
const noted = (all: Rows) => { const n = all.reduce((s, f) => s + (f.n ?? 0), 0), missing = all.reduce((s, f) => s + (f.missing ?? 0), 0); return n ? `${n.toLocaleString()} ${n === 1 ? "function" : "functions"}${missing ? ` · ${missing} without a note` : ""}` : "no functions"; };

function Files({ theme, project, documents, show, explain, goal }: Shared & { explain: Explain; project: number; documents: Documents; goal?: { id: number; file: string } }) {
  const quiet = (label: string, go: () => void) => <Pressable accessibilityRole="button" onPress={go} style={{ paddingVertical: 6 }}><Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>+ {label}</Text></Pressable>;
  return (
    <Level theme={theme} project={project}>
      {(files) => byFolder(files).map(({ folder, title, own }) => (
        <Branch key={folder} theme={theme} title={title} result={`${own.length} ${own.length === 1 ? "file" : "files"} · ${noted(own)}`} first={own.some((f) => f.name === goal?.file)}>
          {() => <>{own.map((f) => (
            <Branch key={f.name} theme={theme} title={f.name.split("/").pop()!} result={noted([f])} first={f.name === goal?.file}>
              {() => (
                <>
                  {documents.filter((d) => d.files.includes(f.name)).map((d) => <Doc key={d.job} theme={theme} d={d} show={show} />)}
                  <Level theme={theme} project={project} file={f.name}>
                    {(functions) => functions.map((x) => <Spot key={x.id} theme={theme} on={x.id === goal?.id}><Leaf theme={theme} name={x.name} detail={x.detail} onPress={() => show({ kind: "function", id: x.id })} /></Spot>)}
                  </Level>
                  {quiet("Write notes for this file", () => explain(project, f.name))}
                </>
              )}
            </Branch>
          ))}{folder ? quiet("Write notes for this folder", () => explain(project, folder)) : null}</>}
        </Branch>
      ))}
    </Level>
  );
}
