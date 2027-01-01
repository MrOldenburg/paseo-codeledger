import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { decideJob, explainCode, MODELS, moveJob, readJob, readWriting } from "../shared/job";
import { browseCode } from "../shared/job";
import { modelSettings } from "../shared/model";
import type { Show } from "./ledger";
import { linkable } from "../shared/names";
import { useModelName } from "./model";
import { Button, Choice, Progress, Row } from "./parts";
import { Branch, JobList, Leaf, type Project } from "./trees";

const KEY = ["codeledger", "job"];
export const NAMES = { "claude-opus-5-6": "Opus 5.6", "claude-sonnet-5-6": "Sonnet 5.6", "claude-haiku-5-5": "Haiku 5.5", local: "Model on this PC" };
export type Model = keyof typeof NAMES;
const NEEDS_YOU = ["document ready", "paused"];
export const SAYS: Record<string, string> = { documenting: "Writing notes", "document ready": "Your turn: read and approve the document", paused: "Paused", done: "Done", stopped: "Stopped" };

export function JobPanel({ theme, here, show, goToJob, part }: Pick<PluginSurfaceProps, "theme"> & { here?: Project; /** Sent here to document this. */ part?: { project: number; path: string }; show: Show; goToJob: (job: number) => void }) {
  const read = useRpc(readJob);
  const explain = useRpc(explainCode);
  const [making, setMaking] = useState(!!part);
  const [path, setPath] = useState(part?.path ?? "");
  const decide = useRpc(decideJob);
  const move = useRpc(moveJob);
  const browse = useRpc(browseCode);
  const queries = useQueryClient();
  const settings = useSettings(modelSettings);
  const hasLocal = settings.status === "ready" && !!settings.values.model, localName = useModelName();
  const [picked, setModel] = useState<Model>();
  const [count, setFiles] = useState<number>();
  const [more, setMore] = useState(false);
  // Whoever has set up the model on this PC isn't asked again. It is free, so it takes all there is; Claude begins with one file.
  const can = (m: Model) => m !== "local" || hasLocal;
  const model = picked && can(picked) ? picked : can("local") ? "local" : MODELS[0], files = count ?? (model === "local" ? 1000 : 1);
  const called = (m: string) => (m === "local" ? localName : NAMES[m as Model] ?? m);
  const query = useQuery({ queryKey: [...KEY, "of", here?.id], queryFn: () => read({ project: here?.id }), refetchInterval: 3000 });
  const projects = useQuery({ queryKey: ["codeledger", "browse"], queryFn: () => browse({}) }).data ?? [];
  const [chosen, setChosen] = useState<string>();
  const act = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => { setMaking(false); return queries.invalidateQueries({ queryKey: KEY }); },
  });
  const job = query.data?.job;
  // Never guessed when there is a choice.
  const folder = chosen ?? here?.folder ?? projects.find((p) => p.id === part?.project)?.folder ?? (projects.length === 1 ? projects[0]!.folder! : "");
  const open = !!job && !["done", "stopped"].includes(job.stage);
  const waiting = (query.data?.waiting ?? []).filter((w) => !here || w.project === here.name);
  const toRead = job?.stage === "document ready";
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const box = { padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };
  const button = (label: string, work: () => Promise<unknown>, off = false, kind?: "main" | "quiet") => <Button key={label} theme={theme} label={label} kind={kind} off={off || act.isPending} onPress={() => act.mutate(work)} />;
  const choice = (label: string, on: boolean, choose: () => void) => <Choice key={label} theme={theme} label={label} on={on} onPress={choose} />;
  const free = !open || toRead || job!.stage === "paused";
  const running = !!job && open && !NEEDS_YOU.includes(job.stage);
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 };
  const error = act.error?.message ?? query.error?.message;

  return (
    <View style={{ gap: 12 }}>
      {error ? <Text style={text}>Error: {error}</Text> : null}
      {waiting.length ? (
        <View style={[box, { gap: 4 }]}>
          <Text style={[text, { fontSize: 16 }]}>Waiting for you</Text>
          {waiting.map((w) => <Leaf key={w.id} theme={theme} name={w.title} detail={here ? undefined : w.project} onPress={() => show({ kind: "document", job: w.id })} />)}
          {waiting.length > 1 ? <Branch theme={theme} title="Approve several at once">{() => [...new Set(waiting.map((w) => w.project))].map((p) => button(`Approve all ${waiting.filter((w) => w.project === p).length} of ${p} unread`, () => decide({ id: waiting.find((w) => w.project === p)!.id, what: "all documents", approved: true })))}</Branch> : null}
        </View>
      ) : null}
      {free && !making ? <Row><Button theme={theme} label="Write notes" kind="main" onPress={() => setMaking(true)} /></Row> : null}
      {free && making ? (
        <View style={[box, { gap: 12, padding: 16 }]}>
          <Text accessibilityRole="header" style={[text, { fontSize: 16, fontWeight: "600" }]}>Write notes{here ? ` in ${here.name}` : ""}</Text>
          {here ? null : <><Text style={muted}>{projects.length ? "In which project?" : "Add a project under Settings first."}</Text><View style={row}>{projects.map((p) => choice(p.name, p.folder === folder, () => setChosen(p.folder)))}</View></>}
          <Text style={muted}>{called(model)} explains what {path ? path : "the whole project"} does, function by function{files < 1000 ? `, in ${files === 1 ? "one file" : `up to ${files} files`}` : ""}. It only reads: nothing is changed.</Text>
          {model === "local" ? null : <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.statusWarning }}>{called(model)} doesn't run on this PC. The code is sent to Anthropic, and it counts toward your Claude plan's limits, which a large project can use up. {hasLocal ? `${localName} does this on this PC.` : "To keep it on this PC, set up a local model behind the gear."}</Text>}
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: more }} onPress={() => setMore(!more)}><Text style={muted}>{more ? "▾" : "▸"} More options</Text></Pressable>
          {more ? (
            <View style={{ gap: 12 }}>
              <View style={{ gap: 6 }}><Text style={muted}>Model</Text><View style={row}>{(["local", ...MODELS] as Model[]).filter(can).map((m) => choice(called(m), m === model, () => setModel(m)))}</View></View>
              <View style={{ gap: 6 }}><Text style={muted}>Folder or file</Text><TextInput accessibilityLabel="Folder or file" value={path} onChangeText={setPath} placeholder="Whole project" placeholderTextColor={theme.colors.foregroundMuted} autoCapitalize="none" style={[text, box]} /></View>
              <View style={{ gap: 6 }}><Text style={muted}>How much</Text><View style={row}>{[1, 10, 100, ...(model === "local" ? [1000] : [])].map((n) => choice(n === 1 ? "One file" : n === 1000 ? "All" : `Up to ${n} files`, n === files, () => setFiles(n)))}</View></View>
            </View>
          ) : null}
          <Row>
            {button(model === "local" ? "Write missing notes" : `Use ${called(model)} anyway`, () => explain({ folder, path, model, files }), !folder, "main")}
            {model === "local" && !path.trim() ? button("Redo all notes", () => explain({ folder, path: "", model, files: 1000, full: true }), !folder) : null}
            <Button theme={theme} label="Cancel" kind="quiet" onPress={() => { act.reset(); setMaking(false); }} />
          </Row>
        </View>
      ) : null}
      {job && open && !toRead && (!here || job.project === here.name) ? (
        <View style={[box, { gap: 8 }]}>
          <Text style={[text, { fontSize: 17, fontWeight: "600" }]}>{SAYS[job.stage] ?? job.stage}</Text>
          <Text style={muted}>{job.project} · {called(job.model)}{job.full ? " · redoing all notes" : ""}{job.more && running ? " · goes on by itself" : ""}</Text>
          {job.progress && job.progress.total > 1 ? <Progress theme={theme} p={job.progress} /> : null}
          <Fold theme={theme} text={job.task} />
          {job.note ? <Fold theme={theme} text={job.note} /> : null}
          {job.model === "local" && job.stage === "documenting" ? <Writing theme={theme} job={job.id} /> : null}
          <Row>
            {job.stage === "paused" ? button("Continue", () => move({ id: job.id, to: "resume" }), false, "main") : null}
            {running ? button("Pause", () => move({ id: job.id, to: "pause" })) : null}
            {job.page ? button("Open the document", async () => show({ kind: "document", job: job.id })) : null}
            {button("Steps so far", async () => goToJob(job.id), false, "quiet")}
            {button("Stop", () => move({ id: job.id, to: "stop" }), false, "quiet")}
          </Row>
          {running ? <Text style={muted}>You can close this screen. You get a notification when it is finished.</Text> : null}
        </View>
      ) : null}
      <Text style={[text, { fontSize: 16, marginTop: 8 }]}>Written so far</Text>
      <JobList theme={theme} here={here} show={show} without={[...waiting.map((w) => w.id), ...(open && !toRead ? [job.id] : [])]} />
    </View>
  );
}

const DOES = { reading: "Reading the code and the notes around it...", writing: "Writing", checking: "Checking this against the code...", correcting: "Correcting" };
/** The document while the model on this PC writes it. */
function Writing({ theme, job }: Pick<PluginSurfaceProps, "theme"> & { job: number }) {
  const read = useRpc(readWriting), scroll = useRef<ScrollView>(null), atEnd = useRef(true);
  const { data, error } = useQuery({ queryKey: ["codeledger", "writing"], queryFn: () => read({}), refetchInterval: 700 });
  const mine = data?.job === job ? data : null; // jobs of other projects may go first
  const muted = { color: theme.colors.foregroundMuted };
  return (
    <View style={{ gap: 6 }}>
      <Text accessibilityLiveRegion="polite" style={[muted, { fontWeight: "600" }]}>{error ? `Can't show what it writes: ${error.message}` : mine ? DOES[mine.step] : "Waiting for the model..."}</Text>
      {mine?.text ? (
        // It follows the text, unless somebody has scrolled up to read.
        <ScrollView ref={scroll} nestedScrollEnabled scrollEventThrottle={100} style={{ maxHeight: 360, borderRadius: 8, backgroundColor: theme.colors.surface2 }} contentContainerStyle={{ padding: 12 }}
          onScroll={({ nativeEvent: e }) => { atEnd.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 40; }}
          onContentSizeChange={() => { if (atEnd.current) scroll.current?.scrollToEnd({ animated: false }); }}>
          <Markdown>{linkable(mine.text)}</Markdown>
        </ScrollView>
      ) : null}
    </View>
  );
}

/** Long text, shut until asked for. */
function Fold({ theme, text }: Pick<PluginSurfaceProps, "theme"> & { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 260 || text.split("\n").length > 3;
  return (
    <View>
      <Text style={{ color: theme.colors.foreground }} numberOfLines={open || !long ? undefined : 3}>{text}</Text>
      {long ? <Pressable accessibilityRole="button" onPress={() => setOpen(!open)}><Text style={{ color: theme.colors.foregroundMuted, textDecorationLine: "underline" }}>{open ? "Show less" : "Show all"}</Text></Pressable> : null}
    </View>
  );
}
