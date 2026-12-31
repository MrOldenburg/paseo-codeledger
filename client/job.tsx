import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { decideJob, explainCode, MODELS, moveJob, readJob, readWriting, startJob } from "../shared/job";
import { browseCode } from "../shared/job";
import { modelSettings } from "../shared/model";
import type { Show } from "./ledger";
import { linkable } from "../shared/names";
import { Branch, JobList, Leaf, type Project } from "./trees";

const KEY = ["codeledger", "job"];
export const NAMES = { "claude-opus-5-6": "Opus 5.6", "claude-sonnet-5-6": "Sonnet 5.6", "claude-haiku-5-5": "Haiku 5.5", local: "Model on this PC" };
export type Model = keyof typeof NAMES;
const STEPS: [name: string, stages: string[]][] = [
  ["Scope", ["scoping", "scope ready"]], ["Tests", ["testing", "commands ready", "proving"]], ["Build", ["building"]], ["Check", ["checking", "check by hand"]], ["Document", ["documenting", "document ready"]], ["Done", ["done"]],
];
const NEEDS_YOU = ["scope ready", "commands ready", "document ready", "check by hand", "paused"];
export const SAYS: Record<string, string> = {
  scoping: "The agent is writing the scope", "scope ready": "Your turn: approve the scope", "commands ready": "Your turn: approve the commands", testing: "The agent is writing the tests", proving: "The new tests run once before the build", building: "The agent is building",
  checking: "The tests are running", "check by hand": "Your turn: check these items yourself", documenting: "The agent is writing the document",
  "document ready": "Your turn: read and approve the document", paused: "Paused", done: "Done", stopped: "Stopped",
};

export function JobPanel({ theme, here, show, goToJob, part }: Pick<PluginSurfaceProps, "theme"> & { here?: Project; /** Sent here to document this. */ part?: { project: number; path: string }; show: Show; goToJob: (job: number) => void }) {
  const read = useRpc(readJob);
  const start = useRpc(startJob);
  const explain = useRpc(explainCode);
  const [explains, setExplains] = useState(!!part);
  const [path, setPath] = useState(part?.path ?? "");
  const decide = useRpc(decideJob);
  const move = useRpc(moveJob);
  const browse = useRpc(browseCode);
  const queries = useQueryClient();
  const settings = useSettings(modelSettings);
  const localCodes = settings.status === "ready" && !!settings.values.agent;
  const [task, setTask] = useState("");
  const [model, setModel] = useState<Model>(MODELS[0]);
  const [files, setFiles] = useState(1);
  const [making, setMaking] = useState(!!part);
  const [note, setNote] = useState("");
  const query = useQuery({ queryKey: [...KEY, "of", here?.id], queryFn: () => read({ project: here?.id }), refetchInterval: 3000 });
  const projects = useQuery({ queryKey: ["codeledger", "browse"], queryFn: () => browse({}) }).data ?? [];
  const [chosen, setChosen] = useState<string>();
  const act = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => { setNote(""); setMaking(false); return queries.invalidateQueries({ queryKey: KEY }); },
  });
  const job = query.data?.job;
  // Never guessed when there is a choice: a job changes files.
  const folder = chosen ?? here?.folder ?? projects.find((p) => p.id === part?.project)?.folder ?? (projects.length === 1 ? projects[0]!.folder! : "");
  const open = !!job && !["done", "stopped"].includes(job.stage);
  const waiting = (query.data?.waiting ?? []).filter((w) => !here || w.project === here.name);
  const toRead = job?.kind === "explain" && job.stage === "document ready";
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const box = { padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };
  const button = (label: string, work: () => Promise<unknown>, off = false) => (
    <Pressable key={label} accessibilityRole="button" accessibilityState={{ disabled: off || act.isPending }} disabled={off || act.isPending} onPress={() => act.mutate(work)} style={[box, { alignSelf: "flex-start", opacity: off ? 0.5 : 1 }]}>
      <Text style={text}>{label}</Text>
    </Pressable>
  );
  const choice = (label: string, on: boolean, choose: () => void) => (
    <Pressable key={label} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={choose} style={[box, { opacity: on ? 1 : 0.6 }]}>
      <Text style={text}>{on ? "● " : "○ "}{label}</Text>
    </Pressable>
  );
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 };
  const error = act.error?.message ?? query.error?.message;
  const noteField = <TextInput accessibilityLabel="Note" value={note} onChangeText={setNote} placeholder="Note (needed to reject)" placeholderTextColor={theme.colors.foregroundMuted} multiline style={[text, box]} />;
  const approve = (what: "scope" | "commands") => (
    <View style={{ gap: 8 }}>
      {job!.commands.length ? (
        <View style={[box, { gap: 8 }]}>
          <Text style={[text, { fontWeight: "600" }]}>{what === "scope" ? "Commands this job may run" : "New commands the agent wants to run"}</Text>
          {job!.commands.map((c) => {
            const files = [...new Set(job!.tests.filter((t) => t.command === c).flatMap((t) => t.source))];
            return (
              <View key={c} style={{ gap: 2 }}>
                <Text selectable style={[text, { fontFamily: "monospace" }]}>{c}</Text>
                {what === "commands" && files.length ? <Text style={muted}>Test in: {files.join(", ")}</Text> : null}
              </View>
            );
          })}
          <Text style={muted}>They run on this computer with your rights, as often as the job needs. Any other command waits for you again. You approve the command, not what is in the files it runs: the agent can still change those.</Text>
        </View>
      ) : what === "scope" ? <Text style={muted}>The agent listed no commands. If it wants to run one, you are asked first.</Text> : null}
      {noteField}
      <View style={row}>
        {button(what === "scope" && job!.commands.length ? "Approve scope and commands" : `Approve ${what}`, () => decide({ id: job!.id, what, approved: true, note }))}
        {button(`Reject ${what}`, () => decide({ id: job!.id, what, approved: false, note }), !note.trim())}
      </View>
    </View>
  );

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
      {(!open || toRead) && !making ? <Pressable accessibilityRole="button" onPress={() => setMaking(true)} style={[box, { alignSelf: "flex-start" }]}><Text style={text}>+ New job</Text></Pressable> : null}
      {(!open || toRead) && making ? (
        <View style={[box, { gap: 8 }]}>
          <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
            <Text style={[text, { fontSize: 16 }]}>New job{here ? ` in ${here.name}` : ""}</Text>
            <Text accessibilityRole="button" onPress={() => setMaking(false)} style={muted}>Cancel</Text>
          </View>
          {here ? null : <><Text style={muted}>{projects.length ? "In which project?" : "Scan a project under Settings first."}</Text><View style={row}>{projects.map((p) => choice(p.name, p.folder === folder, () => setChosen(p.folder)))}</View></>}
          <View style={row}>
            {choice("Change something", !explains, () => { setExplains(false); if (model === "local" && !localCodes) setModel(MODELS[0]); })}
            {choice("Write notes for existing code", explains, () => setExplains(true))}
          </View>
          {explains ? (
            <>
              <Text style={muted}>Which folder or file? Leave it empty for the whole project. One job documents one file, or up to 30 functions of a long one, and starts with the file that others use most. It only reads: nothing is changed or tested.</Text>
              <TextInput accessibilityLabel="Folder or file" value={path} onChangeText={setPath} placeholder="Whole project" placeholderTextColor={theme.colors.foregroundMuted} autoCapitalize="none" style={[text, box]} />
            </>
          ) : <TextInput accessibilityLabel="What should be done" value={task} onChangeText={setTask} placeholder="What should be done?" placeholderTextColor={theme.colors.foregroundMuted} multiline style={[text, box, { minHeight: 80 }]} />}
          <View style={row}>
            {([...MODELS, ...(explains || localCodes ? ["local" as const] : [])]).map((m) => choice(NAMES[m], m === model, () => setModel(m)))}
          </View>
          {explains ? <View style={row}>{[1, 3, 10, 30, 100].map((n) => choice(n === 1 ? "One file" : `Up to ${n} in a row`, n === files, () => setFiles(n)))}</View> : null}
          {model === "local" ? <Text style={muted}>The model you chose under Settings. It uses nothing of your Claude plan, but it is slower and can take the graphics card and much memory while it works. With a start command it loads by itself, and closes ten minutes after the last step. "Stop job" ends it at any time.</Text> : null}
          {explains ? button("Write them", () => explain({ folder, path, model, files }), !folder) : button("Start job", () => start({ folder, task, model }), !task.trim() || !folder)}
        </View>
      ) : null}
      {job && open && !toRead && (!here || job.project === here.name) ? (
        <View style={[box, { gap: 8 }]}>
          <Text style={[text, { fontSize: 17, fontWeight: "600" }]}>{SAYS[job.stage] ?? job.stage}</Text>
          <Text style={muted}>{job.project} · {NAMES[job.model as Model] ?? job.model}{job.more && !toRead ? " · goes on with the next file by itself" : ""}{job.tryNumber ? ` · try ${job.tryNumber} of 3` : ""}</Text>
          {job.stage === "paused" || job.stage === "stopped" ? null : (
            <Text style={muted}>{(job.kind === "explain" ? STEPS.slice(4) : STEPS).map(([name, stages], i) => <Text key={name} style={stages.includes(job.stage) ? [text, { fontWeight: "bold" }] : muted}>{i ? "  ›  " : ""}{name}</Text>)}</Text>
          )}
          <Fold theme={theme} text={job.task} />
          {job.note ? <Fold theme={theme} text={job.note} /> : null}
          {job.kind === "explain" && job.model === "local" && job.stage === "documenting" ? <Writing theme={theme} job={job.id} /> : null}
          {job.scope && open ? (
            <View style={[box, { gap: 6 }]}>
              <Text style={text}>Scope v{job.scope.version} ({job.scope.status})</Text>
              <Fold theme={theme} text={job.scope.goal} />
              {job.scope.items.map((i) => {
                const results = job.results.filter((r) => r.key === i.key);
                return (
                  <View key={i.key} style={{ gap: 2 }}>
                    <Text style={text}>{i.key}. {i.description}{results.length ? ` [${[...new Set(results.map((r) => r.result))].join(", ")}]` : ""}</Text>
                    <Text style={muted}>Checked by: {i.howChecked}. Passes when: {i.passCondition}</Text>
                    {job.tests.filter((t) => t.item === i.key).map((t) => <Text key={t.name} style={muted} numberOfLines={3}>Command: {t.command}</Text>)}
                    {results.filter((r) => r.error).map((r, n) => <Text key={n} style={muted} numberOfLines={12}>{r.error}</Text>)}
                    {job.stage === "check by hand" && results.some((r) => r.result !== "passed") ? (
                      <View style={row}>
                        {button(`${i.key} is right`, () => decide({ id: job.id, what: "item", item: i.key, approved: true, note }))}
                        {button(`${i.key} is wrong`, () => decide({ id: job.id, what: "item", item: i.key, approved: false, note }), !note.trim())}
                      </View>
                    ) : null}
                  </View>
                );
              })}
              <Text style={muted}>Out of scope: {job.scope.outOfScope}</Text>
            </View>
          ) : null}
          {job.stage === "scope ready" ? approve("scope") : job.stage === "commands ready" ? approve("commands") : null}
          {job.stage === "check by hand" ? noteField : null}
          <View style={row}>
            {job.page ? button(job.stage === "document ready" ? "Read the document" : "Open the document", async () => show({ kind: "document", job: job.id })) : null}
            {button(open ? "See the steps so far" : "See how it went", async () => goToJob(job.id))}
          </View>
          <View style={row}>
            {job.stage === "paused" ? button("Resume job", () => move({ id: job.id, to: "resume" })) : null}
            {open ? button("Stop job", () => move({ id: job.id, to: "stop" })) : null}
          </View>
          {open && !NEEDS_YOU.includes(job.stage) ? <Text style={muted}>You can close this screen. You get a notification when it's your turn.</Text> : null}
        </View>
      ) : null}
      <Text style={[text, { fontSize: 16, marginTop: 8 }]}>Earlier jobs</Text>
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
