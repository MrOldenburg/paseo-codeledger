import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { explainCode, moveJob, readJob, readLive } from "../shared/job";
import { modelSettings } from "../shared/model";
import { type HomeView, readHome } from "../shared/project";
import { ago, fenced } from "../shared/names";
import { FunctionSearch } from "./document";
import type { Show } from "./ledger";
import { useModelName } from "./model";
import { Button, Progress, Row, Section, some } from "./parts";
import { Branch, Leaf, type Project } from "./trees";

type Theme = PluginSurfaceProps["theme"];

/** The start page: a box to find functions, how things stand, what the agent in this chat does, and what changed last. */
export function Home({ theme, project, workspaceId, show, goTo }: { theme: Theme; project: Project; workspaceId?: string; show: Show; goTo: (tab: "work" | "setup") => void }) {
  const [typed, setTyped] = useState("");
  const read = useRpc(readHome);
  const model = useSettings(modelSettings);
  const { data, error } = useQuery({ queryKey: ["codeledger", "home", project.id], queryFn: () => read({ project: project.id }), refetchInterval: 5000 });
  const muted = { color: theme.colors.foregroundMuted }, text = { color: theme.colors.foreground };
  const open = (id: number) => show({ kind: "function", id });
  const canWrite = model.status === "ready" && !!model.values.model;
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <FunctionSearch theme={theme} project={project.id} typed={typed} setTyped={setTyped} placeholder={`Find a function in ${project.name}`} open={open} openDocument={(job) => show({ kind: "document", job })} />
      </View>
      {typed.trim().length > 1 ? null : (
        <>
          {data ? <Standing theme={theme} project={project} home={data} goTo={goTo} show={show} canWrite={canWrite} /> : <Text style={muted}>{error?.message ?? "Loading..."}</Text>}
          {workspaceId ? <InThisChat theme={theme} workspaceId={workspaceId} show={show} /> : null}
          {data ? (
            <Section theme={theme} title="Changed recently" folds>{() => data.recent.length
              ? <View>{data.recent.map((r) => <Leaf key={r.id} theme={theme} name={r.name} says={r.says || r.file} detail={`${r.isNew ? "new · " : ""}${ago(r.at)}`} onPress={() => open(r.id)} />)}</View>
              : <Text style={muted}>Nothing has changed since the first scan. New and changed functions show up here by themselves.</Text>}</Section>
          ) : null}
        </>
      )}
    </View>
  );
}

/** Has the model on this PC write notes, all in one go, and shows the way to them. */
export function useWrite(project: Project, started: () => void) {
  const explain = useRpc(explainCode), queries = useQueryClient();
  return useMutation({ mutationFn: (how: { full?: boolean; goOn?: boolean }) => explain({ folder: project.folder!, path: "", model: "local", files: 1000, ...how }), onSuccess: () => { void queries.invalidateQueries({ queryKey: ["codeledger"] }); started(); } });
}

/** How far the notes are, and what waits for a person. */
function Standing({ theme, project, home, goTo, show, canWrite }: { theme: Theme; project: Project; home: HomeView; goTo: (tab: "work" | "setup") => void; show: Show; canWrite: boolean }) {
  const queries = useQueryClient(), name = useModelName();
  const jobs = useRpc(readJob), move = useRpc(moveJob);
  const newest = useQuery({ queryKey: ["codeledger", "job", "of", project.id], queryFn: () => jobs({ project: project.id }), refetchInterval: 3000 }).data;
  const waits = newest?.waiting.filter((w) => w.project === project.name).length ?? 0;
  const last = newest?.job ?? null, notes = last?.kind === "explain" ? last : null;
  const job = notes && !["done", "stopped", "paused", "document ready"].includes(notes.stage) ? notes : null;
  const resting = notes?.stage === "paused" ? notes : null;
  const act = useMutation({ mutationFn: (work: () => Promise<unknown>) => work(), onSuccess: () => queries.invalidateQueries({ queryKey: ["codeledger"] }) });
  const write = useWrite(project, () => goTo("work"));
  const never = home.missing - home.outdated, left = home.unfinished;
  const busy = !!home.writing || !!job, free = !busy && !resting;
  const file = job && (/^Explain (?:.*\/)?([^:]+):/.exec(job.task)?.[1] ?? "how it all fits together");
  const [color, says] = busy ? [theme.colors.accent, job?.full ? `Redoing all notes: ${file}` : `${job && job.model !== "local" ? "Claude" : name} is writing notes: ${file ?? home.writing!.split("/").pop()}`]
    : resting ? [theme.colors.statusWarning, "Writing notes is paused"]
    : home.outdated ? [theme.colors.statusWarning, `${some(home.outdated)} changed since ${home.outdated === 1 ? "its note was" : "their notes were"} written`]
    : left ? [theme.colors.statusWarning, left.complete ? `All notes were redone, except ${some(left.failed)}` : "Redoing all notes was stopped halfway"]
    : home.told ? (never > 0 ? [theme.colors.statusWarning, `${some(never)} still ${never === 1 ? "needs" : "need"} a note`] : [theme.colors.statusSuccess, "Everything is explained and up to date"]) : [theme.colors.foregroundMuted, "No notes yet"];
  const muted = { color: theme.colors.foregroundMuted }, text = { color: theme.colors.foreground };
  const button = (label: string, go: () => void, kind?: "main" | "quiet") => <Button key={label} theme={theme} label={label} kind={kind} off={act.isPending || write.isPending} onPress={go} />;
  const progress = job?.progress ?? resting?.progress ?? (left && !left.complete ? left : null), error = act.error ?? write.error;
  const moving = (id: number, to: "pause" | "resume" | "stop") => () => act.mutate(() => move({ id, to }));
  return (
    <View style={{ gap: 12, padding: 16, borderRadius: 10, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
        <Text accessibilityLiveRegion="polite" style={[text, { flex: 1, fontWeight: "600" }]}>{says}</Text>
      </View>
      {progress && progress.total > 1 ? <Progress theme={theme} p={progress} /> : (
        <Text style={muted}>{home.told ? `${some(home.told)} explained` : `${some(home.missing)} found. You can search and browse them now. Notes that explain them are optional.`}</Text>
      )}
      {resting?.note && resting.note !== "Paused by you" ? <Text style={muted}>{resting.note}</Text> : null}
      {free && home.waits ? <Text style={muted}>{home.waits}</Text> : null}
      {left?.complete && left.failed && free ? <Text style={muted}>{left.failed === 1 ? "It keeps the note it had, if it had one." : "Those keep the notes they had, if they had any."}</Text> : null}
      <Row>
        {job ? <>{button("Watch it", () => goTo("work"), "main")}{button("Pause", moving(job.id, "pause"))}{button("Stop", moving(job.id, "stop"), "quiet")}</> : null}
        {resting ? <>{button("Continue", moving(resting.id, "resume"), "main")}{button("Stop", moving(resting.id, "stop"), "quiet")}</> : null}
        {waits ? button(`${waits} ${waits === 1 ? "document waits" : "documents wait"} for you`, () => goTo("work"), "main") : null}
        {free && canWrite ? <>
          {left ? button(left.complete ? `Try the ${some(left.failed)} again` : "Continue", () => write.mutate({ full: true, goOn: true }), "main") : null}
          {never > 0 ? button(home.told ? `Write ${never.toLocaleString()} missing ${never === 1 ? "note" : "notes"}` : "Write notes", () => write.mutate({}), left ? undefined : "main") : null}
          {home.told || left ? button(left && !left.complete ? "Start over" : "Redo all notes", () => write.mutate({ full: true })) : null}
        </> : null}
        {home.overview ? button("How it fits together", () => show({ kind: "document", job: home.overview! }), "quiet") : null}
        {!canWrite ? button("Choose a model that writes the notes", () => goTo("setup"), home.told ? undefined : "main") : null}
      </Row>
      {free && canWrite ? <Text style={[muted, { fontSize: 13 }]}>{name} writes on this PC and uses no Claude tokens. It keeps the graphics card busy; you can pause it at any time.{home.told ? " Redoing reads all code again together with what is around it, and ends with how it all fits together." : ""}</Text> : null}
      {error ? <Text style={text}>Error: {error.message}</Text> : null}
    </View>
  );
}

/** What the agent beside it changed and looked at: each function once, whatever number of steps it took. */
function InThisChat({ theme, workspaceId, show }: { theme: Theme; workspaceId: string; show: Show }) {
  const read = useRpc(readLive);
  const { data, error } = useQuery({ queryKey: ["codeledger", "live", workspaceId], queryFn: () => read({ workspaceId }), refetchInterval: 2000 });
  const muted = { color: theme.colors.foregroundMuted };
  const steps = data?.steps ?? [], changes = steps.filter((s) => s.did === "changed");
  const once = (all: typeof steps) => [...new Map(all.flatMap((s) => s.functions).map((f) => [f.id, f])).values()];
  const changed = new Set(once(changes).map((f) => f.id)), looked = once(steps.filter((s) => s.did !== "changed")).filter((f) => !changed.has(f.id));
  const leaf = (f: (typeof looked)[number]) => <Leaf key={f.id} theme={theme} name={f.name} says={f.says} onPress={() => show({ kind: "function", id: f.id })} />;
  const label = (t: string) => <Text style={[muted, { fontSize: 13, fontWeight: "600" }]}>{t}</Text>;
  return (
    <Section theme={theme} title="In this chat" detail={data?.agent?.working ? "working now" : undefined} folds>{() => !data ? <Text style={muted}>{error?.message ?? "Loading..."}</Text> : !steps.length ? <Text style={muted}>As soon as the agent looks something up or changes code, you see here which functions, and what they do.</Text> : (
      <View style={{ gap: 14 }}>
        {changes.length ? <View style={{ gap: 4 }}>{label("Changed")}{changes.map((s, i) => (
          <View key={s.id}>
            <Branch theme={theme} title={s.what.split("/").pop()!} result={s.state === "running" ? "now" : undefined} first={i === 0}>{s.diff ? () => <Markdown>{fenced(s.diff!.split("\n").slice(0, 60).join("\n"), "diff")}</Markdown> : undefined}</Branch>
            <View style={{ marginLeft: 12 }}>{s.functions.map(leaf)}</View>
          </View>
        ))}</View> : null}
        {looked.length ? <View style={{ gap: 4 }}>{label("Looked at")}{looked.map(leaf)}</View> : null}
        <Branch theme={theme} title="Every step" result={`${steps.length}`}>{() => steps.map((s) => <Text key={s.id} numberOfLines={2} style={[muted, { paddingVertical: 3 }]}>{s.did[0]!.toUpperCase()}{s.did.slice(1)} {s.what}</Text>)}</Branch>
      </View>
    )}</Section>
  );
}
