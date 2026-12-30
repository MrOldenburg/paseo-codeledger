import { type PluginSurfaceProps, type PluginWorkspacePanelProps, useRpc, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { inShort, isNamed, linkable } from "../shared/names";
import { Pressable, Text, TextInput, View } from "react-native";
import { decideJob, findFunctions, type FunctionView, type JobView, readFunction, readJob, readPath, readReach } from "../shared/job";
import { Pane, Spot } from "./pane";
import { Explanation, Fact, Section } from "./parts";
import { useShow } from "./tabs";
import { Branch, JobCard, Leaf, shorten, useJobs } from "./trees";

type Theme = PluginSurfaceProps["theme"];

/** The document in parts. Every function has its own entry, which leads to its page, also those that are only named. `at` is the one to go to. */
export function DocumentView({ page, theme, at, open }: { page: NonNullable<JobView["page"]>; theme: Theme; at?: number; open: (functionId: number) => void }) {
  const link = { color: theme.colors.foreground, textDecorationLine: "underline" as const };
  const muted = { color: theme.colors.foregroundMuted };
  const named = (all: { id: number; name: string }[]) => all.length ? (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
      <Text style={muted}>Goes with</Text>
      {all.map((m) => <Text key={m.id} accessibilityRole="link" onPress={() => open(m.id)} style={link}>{m.name}</Text>)}
    </View>
  ) : null;
  return (
    <View style={{ gap: 14 }}>
      {page.map((b, i) => {
        if (b.functionId) return <Spot key={i} theme={theme} on={b.functionId === at}><Entry theme={theme} name={b.name} text={b.text} first={b.functionId === at} more={named(b.mentions)} open={() => open(b.functionId!)} /></Spot>;
        const about = /^> (.*)\n*([^]*)$/.exec(b.text); // where it came from, and then the title
        if (about) return <View key={i} style={{ gap: 8 }}><Markdown>{linkable(about[2]!)}</Markdown><Text selectable style={muted}>{about[1]}</Text></View>;
        const [, name, body = ""] = /^## (.+)\n?([^]*)$/.exec(b.text) ?? [];
        if (!name) return <Markdown key={i}>{linkable(b.text)}</Markdown>;
        // The functions themselves follow as entries of their own.
        if (!body.trim()) return <Section key={i} theme={theme} title={name} detail={name === "Functions" ? `${page.filter((x) => x.functionId).length}` : undefined} />;
        if (/^none\.?$/i.test(body.trim())) return <Section key={i} theme={theme} title={name} detail="none" />;
        return <Section key={i} theme={theme} title={name} folds first={at === undefined && ["What it does", "How it works", "Known limits"].includes(name)}>{() => <View style={{ gap: 12 }}><Markdown>{linkable(body)}</Markdown>{named(b.mentions)}</View>}</Section>;
      })}
    </View>
  );
}

/** A function in a document. Shut, it still says in one sentence what it does. */
function Entry({ theme, name, text, first, more, open }: { theme: Theme; name: string; text: string; first: boolean; more: ReactNode; open: () => void }) {
  const [shown, setShown] = useState(first);
  const muted = { color: theme.colors.foregroundMuted };
  const from = text.indexOf("**What:**");
  const [file, ...facts] = (from > 0 ? text.slice(0, from).trim() : "").split(" · ");
  return (
    <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, padding: 14, gap: 14 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ expanded: shown }} onPress={() => setShown(!shown)} style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", flex: 1 }}>{name}</Text>
          <Text style={muted}>{shown ? "Hide" : "Show"}</Text>
        </View>
        {shown ? null : <Text style={muted}>{inShort(text).replaceAll("`", "")}</Text>}
      </Pressable>
      {shown ? (
        <>
          {file ? <View style={{ gap: 8 }}><Text selectable style={muted}>{file}</Text><View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{facts.flatMap((x) => x.split(",")).map((x) => <Fact key={x} theme={theme}>{x}</Fact>)}</View></View> : null}
          <Explanation theme={theme} text={from > 0 ? text.slice(from) : text} />
          {more}
          <Text accessibilityRole="link" onPress={open} style={{ color: theme.colors.foreground, textDecorationLine: "underline" }}>History, uses and code</Text>
        </>
      ) : null}
    </View>
  );
}

/** Where the document is read, it is decided. */
function Approve({ theme, job }: { theme: Theme; job: number }) {
  const decide = useRpc(decideJob);
  const queries = useQueryClient();
  const [note, setNote] = useState("");
  const act = useMutation({ mutationFn: (approved: boolean) => decide({ id: job, what: "document", approved, note }), onSuccess: () => queries.invalidateQueries({ queryKey: ["codeledger"] }) });
  const box = { padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };
  const text = { color: theme.colors.foreground };
  const button = (label: string, approved: boolean, off: boolean) => (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: off || act.isPending }} disabled={off || act.isPending} onPress={() => act.mutate(approved)} style={[box, { opacity: off ? 0.5 : 1 }]}><Text style={text}>{label}</Text></Pressable>
  );
  return (
    <View style={[box, { gap: 8 }]}>
      <Text style={text}>Is this document right?</Text>
      <TextInput accessibilityLabel="Note" value={note} onChangeText={setNote} placeholder="What is wrong? Needed to send it back." placeholderTextColor={theme.colors.foregroundMuted} multiline style={[text, box]} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{button("Approve", true, false)}{button("Send back", false, !note.trim())}</View>
      {act.error ? <Text style={text}>Error: {act.error.message}</Text> : null}
    </View>
  );
}

/** Finds functions and documents by plain words. The one who shows it can keep what is typed. */
export function FunctionSearch({ theme, workspaceId, project, open, openDocument, typed: given, setTyped: give, placeholder = "Find a function by its name, or by what it does", children }: { theme: Theme; workspaceId?: string; project?: number; open: (functionId: number) => void; openDocument?: (job: number) => void; typed?: string; setTyped?: (text: string) => void; placeholder?: string; /** Between the box and what was found. */ children?: ReactNode }) {
  const find = useRpc(findFunctions);
  const [own, setOwn] = useState("");
  const typed = given ?? own, setTyped = give ?? setOwn, text = typed.trim();
  const { data, error } = useQuery({ queryKey: ["codeledger", "find", workspaceId, project, text], queryFn: () => find({ text, workspaceId, project }), enabled: text.length > 1, retry: false });
  const [focus, setFocus] = useState(false);
  const muted = { color: theme.colors.foregroundMuted };
  type Found = NonNullable<typeof data>["functions"][number];
  const found = (f: Found) => <Leaf key={f.id} theme={theme} name={f.name} says={(f.why ?? "").replace(/^(- |\*\*[\w ]+:\*\* ?|(What|Why|Watch out): )+/, "") || f.file} detail={workspaceId || project ? undefined : f.project} onPress={() => { if (!give) setTyped(""); open(f.id); }} />;
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: focus ? theme.colors.foregroundMuted : theme.colors.border, backgroundColor: theme.colors.surface1 }}>
        <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
        <TextInput accessibilityLabel="Find a function" value={typed} onChangeText={setTyped} placeholder={placeholder} placeholderTextColor={theme.colors.foregroundMuted} autoCapitalize="none" autoCorrect={false} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} style={[{ flex: 1, color: theme.colors.foreground, paddingVertical: 11 }, { outlineStyle: "none" } as object /* the box around it shows the focus */]} />
        {typed ? <Pressable accessibilityRole="button" accessibilityLabel="Clear" onPress={() => setTyped("")} style={{ padding: 4 }}><Icon name="X" size={14} color={theme.colors.foregroundMuted} /></Pressable> : null}
      </View>
      {children}
      {text.length > 1 ? (
        <View>
          {error ? <Text style={muted}>{error.message}</Text> : null}
          {data && !data.functions.length && !data.documents.length ? <Text style={muted}>Nothing found. Try fewer or other words. What a function does can only be found once it has a note.</Text> : null}
          {data?.functions.slice(0, 8).map(found)}
          {openDocument ? data?.documents.map((d) => <Leaf key={`d${d.id}`} theme={theme} name={d.title} says="Document" onPress={() => openDocument(d.job)} />) : null}
          {data?.functions.slice(8).map(found)}
        </View>
      ) : null}
    </View>
  );
}

/** The document of a job. */
export function JobDocument({ theme, job, at, open }: { theme: Theme; job: number; at?: number; open: (functionId: number) => void }) {
  const read = useRpc(readJob);
  const query = useQuery({ queryKey: ["codeledger", "job", job], queryFn: () => read({ id: job }), refetchInterval: 5000 });
  const page = query.data?.job?.page;
  if (page) return (
    <View style={{ gap: 12 }}>
      {query.data?.job?.stage === "document ready" ? <Approve theme={theme} job={job} /> : null}
      <DocumentView page={page} theme={theme} at={at} open={open} />
    </View>
  );
  return <Text style={{ color: theme.colors.foregroundMuted }}>{query.error?.message ?? (query.isPending ? "Loading..." : "This job has no document yet.")}</Text>;
}

/** The tab says what is in it. */
function useTitle(tab: { setTitle(title: string | null): void }, title?: string) {
  const { setTitle } = tab;
  useEffect(() => { if (title) setTitle(title); }, [title, setTitle]);
}

/** A document as a tab of the second window. */
export function DocumentPanel({ theme, layout, workspaceId, params, tab }: PluginWorkspacePanelProps<{ job: number; at?: number }>) {
  const show = useShow(workspaceId);
  useTitle(tab, useJobs().data?.find((j) => j.id === params.job)?.title);
  return (
    <Pane theme={theme} compact={layout.compact}>
      <JobDocument key={`${params.job} ${params.at}`} theme={theme} job={params.job} at={params.at} open={(id) => show({ kind: "function", id })} />
    </Pane>
  );
}

/** A job as a tab of the second window. */
export function JobTab({ theme, layout, workspaceId, params, tab, navigation }: PluginWorkspacePanelProps<{ job: number }>) {
  const job = useJobs().data?.find((j) => j.id === params.job);
  useTitle(tab, job && (job.title || shorten(job.task)));
  return <Pane theme={theme} compact={layout.compact}><JobCard theme={theme} job={params.job} show={useShow(workspaceId)} openAgent={navigation && ((agentId) => navigation.openAgent({ agentId }))} /></Pane>;
}

/** A function as a tab of the second window. Without one, a search. */
export function FunctionPanel({ theme, layout, workspaceId, params, tab }: PluginWorkspacePanelProps<{ id?: number; name?: string }>) {
  const tabs = useWorkspaceLayout(workspaceId);
  const show = useShow(workspaceId);
  const open = (id: number) => show({ kind: "function", id });
  const read = useRpc(readFunction);
  const { id, name } = params;
  useTitle(tab, useQuery({ queryKey: ["codeledger", "function", id], queryFn: () => read({ id: id! }), enabled: id !== undefined }).data?.name ?? name);
  return (
    <Pane theme={theme} compact={layout.compact}>
      {id === undefined ? <FunctionSearch theme={theme} workspaceId={workspaceId} open={open} /> : null}
      {id === undefined && name ? <Named theme={theme} workspaceId={workspaceId} name={name} open={(found) => { open(found); tabs.close(tab.id); }} /> : null}
      {id === undefined ? null : <FunctionCard key={id} theme={theme} id={id} open={open} openJob={(job) => show({ kind: "job", job })} openDocument={(job) => show({ kind: "document", job, at: id })}
        showInData={() => void tabs.open({ panelId: "ledger", params: { function: id } }, { placement: { type: "explorer" } })} />}
    </Pane>
  );
}

/** Somebody clicked a name in a chat: goes to the function that has it, or asks which one. */
function Named({ theme, workspaceId, name, open }: { theme: Theme; workspaceId: string; name: string; open: (functionId: number) => void }) {
  const find = useRpc(findFunctions);
  const { data, error } = useQuery({ queryKey: ["codeledger", "find", workspaceId, name], queryFn: () => find({ text: name, workspaceId }), retry: false });
  const same = data?.functions.filter((f) => isNamed(f.name, name)) ?? [];
  const only = same.length === 1 ? same[0]!.id : undefined;
  useEffect(() => { if (only !== undefined) open(only); }, [only]);
  const muted = { color: theme.colors.foregroundMuted };
  if (!data || only !== undefined) return <Text style={muted}>{error?.message ?? "Loading..."}</Text>;
  return (
    <View style={{ gap: 8 }}>
      <Text style={muted}>{same.length ? `${same.length} functions are called ${name}. Which one?` : `No function in this project is called ${name}, as of the last scan.`}</Text>
      {same.map((f) => <Leaf key={f.id} theme={theme} name={f.name} says={f.file} onPress={() => open(f.id)} />)}
    </View>
  );
}

const when = (at: string) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Each version: what it was made for, whether it was proven, and what it changed. Newest first. */
function Lineage({ theme, versions, openJob, code }: { theme: Theme; versions: FunctionView["lineage"]; openJob: (job: number) => void; code: (body: string, language: string) => ReactNode }) {
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  return (
    <View style={{ gap: 20 }}>
      {versions.map((v, i) => {
        const again = v.job !== null && versions[i - 1]?.job === v.job; // the same job went on: its story stands at the version above
        const bad = v.proof.filter((p) => p.result !== "passed").length;
        const says = [v.proof.length ? (bad ? `✕ ${bad} of ${v.proof.length} checks not passed` : `✓ ${v.proof.length} ${v.proof.length === 1 ? "check" : "checks"} passed`) : null, v.document?.endsWith("approved") ? "document approved" : v.document ? "document not approved yet" : null].filter(Boolean).join(" · ");
        return (
          <View key={v.version} style={{ gap: 6, paddingLeft: 14, borderLeftWidth: 2, borderColor: i === 0 ? theme.colors.foregroundMuted : theme.colors.border }}>
            <Text style={muted}><Text style={[text, { fontWeight: "bold" }]}>v{v.version}</Text>{i === 0 ? " · now" : ""} · {when(v.at)}</Text>
            {!v.job ? <Text style={muted}>{i === versions.length - 1 ? "Was there at the first scan" : "Changed outside a job, found by a scan"}</Text>
              : again ? <Text style={muted}>An earlier step of the same job</Text>
              : <Text accessibilityRole="link" onPress={() => openJob(v.job!)} style={[text, { textDecorationLine: "underline" }]}>{shorten(v.title ?? `Job ${v.job}`)}</Text>}
            {says ? <Text style={muted}>{says}</Text> : null}
            {v.changes ? <Branch theme={theme} title="What changed">{() => code(v.changes!, "diff")}</Branch> : null}
            {v.proof.length ? <Branch theme={theme} title="Checks">{() => v.proof.map((p) => <Text key={p.run} style={[muted, { paddingVertical: 3 }]}>{p.result === "passed" ? "✓" : "✕"} {p.name}</Text>)}</Branch> : null}
          </View>
        );
      })}
    </View>
  );
}

/** Everything a change to it can reach, nearest first. */
function Reach({ theme, id, open }: { theme: Theme; id: number; open: (functionId: number) => void }) {
  const read = useRpc(readReach);
  const { data, error } = useQuery({ queryKey: ["codeledger", "reach", id], queryFn: () => read({ id }) });
  const muted = { color: theme.colors.foregroundMuted };
  if (!data) return <Text style={muted}>{error?.message ?? "Loading..."}</Text>;
  const real = data.filter((r) => !r.test), far = real.filter((r) => r.step > 2), tests = data.filter((r) => r.test);
  const group = (title: string, all: typeof data, first = false) => all.length ? (
    <Branch key={title} theme={theme} title={`${title}: ${all.length}`} first={first}>{() => (
      <View>
        {all.slice(0, 40).map((r) => <Leaf key={r.id} theme={theme} name={r.name} says={r.says || r.file} onPress={() => open(r.id)} />)}
        {all.length > 40 ? <Text style={muted}>and {all.length - 40} more</Text> : null}
      </View>
    )}</Branch>
  ) : null;
  if (!data.length) return <Text style={muted}>Nothing that the scan can see calls it.</Text>;
  return <View>{group("Calls it directly", real.filter((r) => r.step === 1), true)}{group("One step further", real.filter((r) => r.step === 2))}{group("Further away", far)}{group("Tests", tests)}</View>;
}

/** Pick another function, and see the calls that join the two. Each one opens as a tab. */
function Path({ theme, id, workspaceId, open }: { theme: Theme; id: number; workspaceId?: string; open: (functionId: number) => void }) {
  const [to, setTo] = useState<number>();
  const read = useRpc(readPath);
  const { data, error, isFetching } = useQuery({ queryKey: ["codeledger", "path", id, to], queryFn: () => read({ from: id, to: to! }), enabled: to !== undefined });
  const muted = { color: theme.colors.foregroundMuted };
  return (
    <View style={{ gap: 12 }}>
      <FunctionSearch theme={theme} workspaceId={workspaceId} open={setTo} />
      {to === undefined ? null : !data ? <Text style={muted}>{error?.message ?? (isFetching ? "Loading..." : "No chain of calls joins these two. Shared data, an event or a timer might.")}</Text> : (
        <View style={{ gap: 6 }}>
          <Text style={muted}>{data.back ? "It is the other way round: " : ""}{data.chain.length - 1} {data.chain.length === 2 ? "call" : "calls"}</Text>
          {data.chain.map((n) => (
            <View key={n.id} style={{ gap: 6 }}>
              <Leaf theme={theme} name={n.name} says={n.says || n.file} onPress={() => open(n.id)} />
              {n.call ? <Text style={[muted, { paddingLeft: 14, borderLeftWidth: 2, borderColor: theme.colors.border, fontFamily: "monospace" }]} numberOfLines={2}>{n.call}</Text> : null}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

/** One function: what it is for, where it came from, what it touches, what changed and its code. */
export function FunctionCard({ theme, id, open, openJob, openDocument, showInData, beside }: { theme: Theme; id: number; openDocument: (job: number) => void; showInData: () => void; open: (functionId: number) => void; openJob: (job: number) => void; beside?: (workspaceId: string) => void }) {
  const read = useRpc(readFunction);
  const { data: f, error } = useQuery({ queryKey: ["codeledger", "function", id], queryFn: () => read({ id }) });
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  if (!f) return <Text style={muted}>{error?.message ?? "Loading..."}</Text>;
  const action = (label: string, go: () => void) => <Text accessibilityRole="link" onPress={go} style={[text, { textDecorationLine: "underline" }]}>{label}</Text>;
  const code = (body: string, language: string) => <Markdown>{`~~~~${language}\n${body}\n~~~~`}</Markdown>;
  const links = (name: string, all: { id: number; name: string }[]) => (
    <Section theme={theme} title={name} detail={all.length ? `${all.length}` : "nothing"} folds first={all.length < 9}>
      {all.length ? () => (
        <View>
          {all.slice(0, 60).map((l) => <Leaf key={l.id} theme={theme} name={l.name} onPress={() => open(l.id)} />)}
          {all.length > 60 ? <Text style={muted}>and {all.length - 60} more</Text> : null}
        </View>
      ) : undefined}
    </Section>
  );
  const codeOf = <Section theme={theme} title="Code" detail={`${f.code.split("\n").length} ${f.code.includes("\n") ? "lines" : "line"}`} folds first={!f.explanation}>{() => code(f.code, f.file.split(".").pop() ?? "")}</Section>;
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 10 }}>
        <Text accessibilityRole="header" style={[text, { fontSize: 24, fontWeight: "700" }]}>{f.name}</Text>
        <Text selectable style={muted}>{f.file}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Fact theme={theme}>fn_{f.id}</Fact><Fact theme={theme}>version {f.version}</Fact><Fact theme={theme}>{f.docStatus === "current" ? "note up to date" : f.docStatus}</Fact>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
          {f.document ? action("Read it in its document", () => openDocument(f.document!.job)) : null}
          {action("Show in Code", showInData)}
          {beside && f.workspaceId ? action("Open beside the chat", () => beside(f.workspaceId!)) : null}
        </View>
      </View>
      <View style={{ borderTopWidth: 1, borderColor: theme.colors.border, paddingTop: 16 }}>
        {f.explanation ? <Explanation theme={theme} text={f.explanation} /> : <Text style={muted}>No note yet. You can have it written from its file, under Code.</Text>}
      </View>
      {f.explanation ? null : codeOf}
      <Section theme={theme} title="History" detail={`${f.lineage.length} ${f.lineage.length === 1 ? "version" : "versions"}`} folds>{() => <Lineage theme={theme} versions={f.lineage} openJob={openJob} code={code} />}</Section>
      {links("Uses", f.uses)}
      {links("Used by", f.usedBy)}
      <Section theme={theme} title="What a change affects" folds first={false}>{() => <Reach theme={theme} id={id} open={open} />}</Section>
      <Section theme={theme} title="How it leads to another function" folds first={false}>{() => <Path theme={theme} id={id} workspaceId={f.workspaceId ?? undefined} open={open} />}</Section>
      {f.triedBefore.length ? <Section theme={theme} title="Tried and rejected" folds>{() => f.triedBefore.map((t, i) => <Markdown key={i}>{t}</Markdown>)}</Section> : null}
      {f.explanation ? codeOf : null}
    </View>
  );
}
