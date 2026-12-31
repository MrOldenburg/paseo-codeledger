import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type Asked, askLocal, clearAsked, explainCode, moveJob, readAsked, readJob, readLive } from "../shared/job";
import { modelSettings } from "../shared/model";
import { allowNotes, readHome } from "../shared/project";
import { ago, linkable } from "../shared/names";
import { FunctionSearch } from "./document";
import type { Show } from "./ledger";
import { useModelName } from "./model";
import { Section } from "./parts";
import { Branch, Leaf, type Project } from "./trees";

type Theme = PluginSurfaceProps["theme"];
const SAYS: Record<Asked["state"], string> = { starting: "Starting the model. A large one takes a minute or two...", reading: "Reading. New notes take up to a minute, once...", looking: "Looking at the code...", answering: "Answering...", done: "", failed: "This went wrong" };

/** The start page: one box to find or ask, how things stand, what the agent in this chat does, and what changed last. */
export function Home({ theme, project, workspaceId, show, goTo }: { theme: Theme; project: Project; workspaceId?: string; show: Show; goTo: (tab: "work" | "setup") => void }) {
  const [typed, setTyped] = useState("");
  const read = useRpc(readHome), send = useRpc(askLocal);
  const queries = useQueryClient(), model = useSettings(modelSettings), name = useModelName();
  const { data, error } = useQuery({ queryKey: ["codeledger", "home", project.id], queryFn: () => read({ project: project.id }), refetchInterval: 5000 });
  const ask = useMutation({ mutationFn: () => send({ project: project.id, question: typed.trim() }), onSuccess: () => { setTyped(""); void queries.invalidateQueries({ queryKey: ["codeledger", "asked", project.id] }); } });
  const muted = { color: theme.colors.foregroundMuted }, text = { color: theme.colors.foreground };
  const open = (id: number) => show({ kind: "function", id });
  const canAsk = model.status === "ready" && !!model.values.model;
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <FunctionSearch theme={theme} project={project.id} typed={typed} setTyped={setTyped} placeholder={canAsk ? `Find a function in ${project.name}, or ask a question` : `Find a function in ${project.name}`} open={open} openDocument={(job) => show({ kind: "document", job })}>
          {canAsk && typed.trim().length > 2 ? (
            <Pressable accessibilityRole="button" disabled={ask.isPending} onPress={() => ask.mutate()} style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
              <Icon name="MessageCircleQuestion" size={16} color={theme.colors.foreground} />
              <View style={{ flex: 1 }}><Text style={text}>Ask {name}</Text><Text style={[muted, { fontSize: 12 }]}>Answers from the notes and the code, on this PC. Uses no Claude tokens. It can be wrong.</Text></View>
            </Pressable>
          ) : null}
        </FunctionSearch>
        {ask.error ? <Text style={text}>Error: {ask.error.message}</Text> : null}
      </View>
      {typed.trim().length > 1 ? null : (
        <>
          {data ? <Standing theme={theme} project={project} home={data} goTo={goTo} show={show} canWrite={canAsk} /> : <Text style={muted}>{error?.message ?? "Loading..."}</Text>}
          <Answers theme={theme} project={project.id} />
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

/** Reads all of a project again, from the bottom up, and writes how it fits together. Notes that are being written meanwhile make way for it. */
export function FullPass({ theme, folder }: { theme: Theme; folder: string }) {
  const explain = useRpc(explainCode), queries = useQueryClient(), name = useModelName();
  const [sure, setSure] = useState(false);
  const run = useMutation({ mutationFn: () => explain({ folder, path: "", model: "local", files: 1000, full: true }), onSuccess: () => { setSure(false); void queries.invalidateQueries({ queryKey: ["codeledger"] }); } });
  const text = { color: theme.colors.foreground }, muted = { color: theme.colors.foregroundMuted };
  const button = (label: string, go: () => void) => <Pressable accessibilityRole="button" disabled={run.isPending} onPress={go} style={{ paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.surface2, alignSelf: "flex-start" }}><Text style={text}>{label}</Text></Pressable>;
  if (run.isSuccess) return <Text style={muted}>The full pass has started. You can follow or stop it under Jobs.</Text>;
  if (!sure) return button("Full pass", () => setSure(true));
  return (
    <View style={{ gap: 8 }}>
      <Text style={muted}>{name} reads all the code again, in the order of its calls and together with the notes on what is around it. It renews every note, and then writes how the whole project fits together. Old notes stay until the new ones are there. If notes are being written now, this takes over. It uses no Claude tokens, but keeps the graphics card and much memory busy until it is done.</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>{button(run.isPending ? "Starting..." : "Start", () => run.mutate())}{button("Not now", () => { run.reset(); setSure(false); })}</View>
      {run.error ? <Text style={text}>Error: {run.error.message}</Text> : null}
    </View>
  );
}

/** How far the notes are, and what waits for a person. */
function Standing({ theme, project, home, goTo, show, canWrite }: { theme: Theme; project: Project; home: { overview: number | null; told: number; missing: number; outdated: number; writing: string | null; waiting: number }; goTo: (tab: "work" | "setup") => void; show: Show; canWrite: boolean }) {
  const queries = useQueryClient(), name = useModelName();
  const allow = useRpc(allowNotes), explain = useRpc(explainCode), jobs = useRpc(readJob), move = useRpc(moveJob);
  const newest = useQuery({ queryKey: ["codeledger", "job", "of", project.id], queryFn: () => jobs({ project: project.id }), refetchInterval: 5000 }).data;
  const waits = newest?.waiting.filter((w) => w.project === project.name).length ?? 0;
  const job = newest?.job?.project === project.name && newest.job.kind === "explain" && !["done", "stopped", "paused", "document ready"].includes(newest.job.stage) ? newest.job : null;
  /** Stopped halfway, such as by a restart of Paseo. */
  const resting = newest?.job?.kind === "explain" && newest.job.stage === "paused" ? newest.job : null;
  const act = useMutation({ mutationFn: (work: () => Promise<unknown>) => work(), onSuccess: () => queries.invalidateQueries({ queryKey: ["codeledger"] }) });
  const [sure, setSure] = useState(false);
  const never = home.missing - home.outdated, some = (n: number) => `${n.toLocaleString()} ${n === 1 ? "function" : "functions"}`;
  const busy = !!home.writing || !!job;
  const [color, says] = busy && job?.full ? [theme.colors.accent, `Full pass: ${/^Explain (?:.*\/)?([^:]+):/.exec(job.task)?.[1] ?? "how it all fits together"}`]
    : busy ? [theme.colors.accent, home.writing ? `${name} is writing notes for ${home.writing.split("/").pop()}` : `Notes are being written: ${/^Explain (?:.*\/)?([^:]+):/.exec(job!.task)?.[1] ?? "one moment"}`]
    : home.outdated ? [theme.colors.statusWarning, `${some(home.outdated)} changed since ${home.outdated === 1 ? "its note was" : "their notes were"} written`]
    : home.told ? (never > 0 ? [theme.colors.statusWarning, `${some(never)} still ${never === 1 ? "needs" : "need"} a note`] : [theme.colors.statusSuccess, "Everything is explained and up to date"]) : [theme.colors.foregroundMuted, "No notes yet"];
  const muted = { color: theme.colors.foregroundMuted }, text = { color: theme.colors.foreground };
  const button = (label: string, go: () => void) => <Pressable key={label} accessibilityRole="button" disabled={act.isPending} onPress={go} style={{ paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.surface2, alignSelf: "flex-start" }}><Text style={text}>{label}</Text></Pressable>;
  return (
    <View style={{ gap: 10, padding: 14, borderRadius: 10, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
        <Text accessibilityLiveRegion="polite" style={[text, { flex: 1, fontWeight: "600" }]}>{says}</Text>
      </View>
      <Text style={muted}>{home.told ? `${some(home.told)} explained` : `${some(home.missing)} found. You can search and browse them now. Notes that explain them are optional: a model on this PC can write them, or Claude, under Code.`}{busy && home.missing ? ` · ${home.missing.toLocaleString()} to go` : ""}</Text>
      {job ? button("See or stop it", () => goTo("work")) : null}
      {resting ? button("Go on writing notes", () => act.mutate(() => move({ id: resting.id, to: "resume" }))) : null}
      {newest?.job && !resting && ["scope ready", "commands ready", "check by hand", "paused"].includes(newest.job.stage) ? button(newest.job.stage === "paused" ? "A job is paused" : "A job waits for you", () => goTo("work")) : null}
      {waits ? button(`${waits} ${waits === 1 ? "document waits" : "documents wait"} for you`, () => goTo("work")) : null}
      {home.waiting && !busy ? button("Write their notes", () => act.mutate(() => allow({ project: project.id }))) : null}
      {never > 0 && !busy && !resting && canWrite && !sure ? button(`Write the missing ${never === 1 ? "note" : "notes"}`, () => setSure(true)) : null}
      {canWrite && !sure && !job?.full && !resting?.full ? <FullPass theme={theme} folder={project.folder!} /> : null}
      {home.overview ? button("How it fits together", () => show({ kind: "document", job: home.overview! })) : null}
      {sure && !busy ? (
        <View style={{ gap: 8 }}>
          <Text style={muted}>{name} works on this PC until they are done, one file after the other. It uses no Claude tokens, but keeps the graphics card and much memory busy. You can stop it under Jobs.</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>{button("Start", () => { setSure(false); act.mutate(() => explain({ folder: project.folder!, path: "", model: "local", files: 1000 })); })}{button("Not now", () => setSure(false))}</View>
        </View>
      ) : null}
      {!canWrite ? button("Choose a model that writes the notes", () => goTo("setup")) : null}
      {act.error ? <Text style={text}>Error: {act.error.message}</Text> : null}
    </View>
  );
}

/** What was asked, and what the model on this PC said. */
function Answers({ theme, project }: { theme: Theme; project: number }) {
  const read = useRpc(readAsked), clear = useRpc(clearAsked), queries = useQueryClient();
  const key = ["codeledger", "asked", project];
  const { data } = useQuery({ queryKey: key, queryFn: () => read({ project }), refetchInterval: (q) => (q.state.data?.asked.some((a) => a.state !== "done" && a.state !== "failed") ? 700 : false) });
  const empty = useMutation({ mutationFn: () => clear({ project }), onSuccess: () => queries.invalidateQueries({ queryKey: key }) });
  const muted = { color: theme.colors.foregroundMuted };
  if (!data?.asked.length) return null;
  return (
    <Section theme={theme} title="Your questions" folds>{() => (
      <View style={{ gap: 18 }}>
        {data.asked.map((a) => (
          <View key={a.id} style={{ gap: 8 }}>
            <Text selectable style={{ color: theme.colors.foreground, fontWeight: "600" }}>{a.question}</Text>
            {SAYS[a.state] ? <Text accessibilityLiveRegion="polite" style={muted}>{SAYS[a.state]}</Text> : null}
            {a.answer ? <Markdown>{linkable(a.answer)}</Markdown> : null}
            {a.state === "done" ? <Text style={[muted, { fontSize: 12 }]}>{a.looked.length ? `Looked up: ${a.looked.join(" · ")}` : "From the notes only"} · {a.seconds} s</Text> : null}
          </View>
        ))}
        <Text accessibilityRole="button" onPress={() => empty.mutate()} style={[muted, { textDecorationLine: "underline" }]}>Clear</Text>
      </View>
    )}</Section>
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
            <Branch theme={theme} title={s.what.split("/").pop()!} result={s.state === "running" ? "now" : undefined} first={i === 0}>{s.diff ? () => <Markdown>{`~~~~diff\n${s.diff!.split("\n").slice(0, 60).join("\n")}\n~~~~`}</Markdown> : undefined}</Branch>
            <View style={{ marginLeft: 12 }}>{s.functions.map(leaf)}</View>
          </View>
        ))}</View> : null}
        {looked.length ? <View style={{ gap: 4 }}>{label("Looked at")}{looked.map(leaf)}</View> : null}
        <Branch theme={theme} title="Every step" result={`${steps.length}`}>{() => steps.map((s) => <Text key={s.id} numberOfLines={2} style={[muted, { paddingVertical: 3 }]}>{s.did[0]!.toUpperCase()}{s.did.slice(1)} {s.what}</Text>)}</Branch>
      </View>
    )}</Section>
  );
}
