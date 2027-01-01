import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { FunctionCard, JobDocument } from "./document";
import { Home } from "./home";
import { JobPanel } from "./job";
import { ModelSettings } from "./model";
import { Pane } from "./pane";
import { ScanPanel } from "./scan";
import { CodePanel, JobCard } from "./trees";
import { browseCode, readFunction, readLive } from "../shared/job";
import { addHere, startScan } from "../shared/project";

/** What is open beside the tabs. */
export type Side = { kind: "function"; id: number } | { kind: "document"; job: number; /** The function to go to in it. */ at?: number } | { kind: "job"; job: number };
export type Show = (side: Side) => void;
const TABS = { home: "Home", data: "Code", work: "Notes", setup: "Settings" };
type Tab = keyof typeof TABS;

/** The project somebody looked at last, for as long as the app is open. */
let lastPicked: number | undefined;

/** All of CodeLedger. Functions and documents open in the right half, so that nobody loses their place. */
export function LedgerScreen({ theme, layout, navigation, params, openBeside, workspaceId, revision }: PluginSurfaceProps & { revision?: number; /** Beside a chat: follows the agent there. */ workspaceId?: string; params: Record<string, string>; openBeside: (workspaceId: string, side: Side) => void }) {
  const [tab, setTab] = useState<Tab>("home");
  const [trail, setTrail] = useState<Side[]>([]);
  const [followed, setFollowed] = useState("");
  const [picked, setPicked] = useState<number | undefined>(workspaceId ? undefined : lastPicked);
  const [reveal, setReveal] = useState<number>();
  const card = useRpc(readFunction);
  const revealed = useQuery({ queryKey: ["codeledger", "function", reveal], queryFn: () => card({ id: reveal! }), enabled: reveal !== undefined }).data?.projectId;
  const showInData = (id: number) => { setTab("data"); setPicked(undefined); setReveal(id); if (layout.compact) setTrail([]); };
  const [part, setPart] = useState<{ project: number; path: string }>();
  // A link from elsewhere wins over the tab that was open.
  const link = JSON.stringify([params, revision]);
  if (followed !== link) {
    setFollowed(link);
    if (params.tab && params.tab in TABS) setTab(params.tab as Tab);
    const id = Number(params.function);
    if (id) { setTab("data"); setPicked(undefined); setReveal(id); if (!workspaceId) setTrail([{ kind: "function", id }]); }
  }
  // Beside a chat, only the project of that chat matters.
  const live = useRpc(readLive);
  const browse = useRpc(browseCode);
  const project = useQuery({ queryKey: ["codeledger", "live", workspaceId], queryFn: () => live({ workspaceId: workspaceId! }), enabled: !!workspaceId }).data?.project;
  const all = useQuery({ queryKey: ["codeledger", "browse"], queryFn: () => browse({}) }).data;
  const here = all?.find((p) => p.id === project);
  const shown = here ?? (workspaceId ? all?.find((p) => p.id === picked) : (all?.find((p) => p.id === (picked ?? revealed)) ?? [...(all ?? [])].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0]));
  const side = trail.at(-1);
  // Beside a chat everything opens as a tab of the second window. On its own screen, in the right half.
  const show: Show = (next) => workspaceId ? openBeside(workspaceId, next) : setTrail((t) => [...t.slice(-30), next]);
  const small = (label: string, onPress: () => void) => (
    <Pressable key={label} accessibilityRole="button" onPress={onPress} style={{ paddingVertical: 6, paddingHorizontal: 10 }}><Text style={{ color: theme.colors.foregroundMuted }}>{label}</Text></Pressable>
  );
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 }}>
      {side && layout.compact ? null : (
        <Pane theme={theme} compact={layout.compact}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 4, borderBottomWidth: 1, borderColor: theme.colors.border }}>
            {(Object.keys(TABS) as Tab[]).map((t) => (
              <Pressable key={t} accessibilityRole="tab" accessibilityLabel={TABS[t]} accessibilityState={{ selected: t === tab }} onPress={() => setTab(t)} style={{ paddingVertical: 10, paddingHorizontal: 14, marginLeft: t === "setup" ? "auto" : 0, borderBottomWidth: 2, borderColor: t === tab ? theme.colors.foreground : "transparent" }}>
                {t === "setup" ? <Icon name="Settings" size={17} color={t === tab ? theme.colors.foreground : theme.colors.foregroundMuted} /> : <Text style={{ color: t === tab ? theme.colors.foreground : theme.colors.foregroundMuted }}>{TABS[t]}</Text>}
              </Pressable>
            ))}
          </View>
          {tab !== "setup" && !workspaceId && (all?.length ?? 0) > 1 ? (
            <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {all!.map((p) => <Pressable key={p.id} accessibilityRole="radio" accessibilityState={{ checked: p === shown }} onPress={() => { lastPicked = p.id; setPicked(p.id); setReveal(undefined); }} style={{ paddingVertical: 5, paddingHorizontal: 12, borderRadius: 14, backgroundColor: p === shown ? theme.colors.surface2 : "transparent" }}><Text style={{ color: p === shown ? theme.colors.foreground : theme.colors.foregroundMuted }}>{p.name}</Text></Pressable>)}
            </View>
          ) : null}
          {workspaceId && !here && shown ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>{small("‹ All projects", () => { setPicked(undefined); setTab("home"); })}<Text style={{ color: theme.colors.foreground }}>{shown.name}</Text></View>
          ) : null}
          {(tab === "home" || tab === "data") && !shown ? (
            !all || (workspaceId && project === undefined) ? <Text style={{ color: theme.colors.foregroundMuted }}>Loading...</Text>
            : workspaceId ? <AddHere theme={theme} workspaceId={workspaceId} pick={setPicked} />
            : <View style={{ gap: 12, paddingVertical: 12 }}>
                <Text style={{ color: theme.colors.foregroundMuted }}>CodeLedger has no projects yet. Open it from a project's workspace to add that project, or choose one here.</Text>
                <Pressable accessibilityRole="button" onPress={() => setTab("setup")} style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 }}><Text style={{ color: theme.colors.foreground }}>Choose a project</Text></Pressable>
              </View>
          ) : null}
          {tab === "home" && shown ? <Home key={shown.id} theme={theme} project={shown} workspaceId={here && workspaceId} show={show} goTo={setTab} /> : null}
          {tab === "work" ? <JobPanel theme={theme} here={shown} key={JSON.stringify([part, shown?.id])} show={show} goToJob={(id) => show({ kind: "job", job: id })} part={part} /> : null}
          {tab === "data" && shown ? <CodePanel key={shown.id} theme={theme} project={shown} show={show} explain={(project, path) => { setPart({ project, path }); setTab("work"); }} reveal={reveal} /> : null}
          {tab === "setup" ? <><ScanPanel theme={theme} follow={(id) => { if (!workspaceId) lastPicked = id; setPicked(id); setTab("work"); }} /><ModelSettings theme={theme} /></> : null}
        </Pane>
      )}
      {side ? (
        <View style={{ flex: 1, borderLeftWidth: layout.compact ? 0 : 1, borderColor: theme.colors.border }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 14, paddingTop: 8 }}>
            {trail.length > 1 ? small("‹ Back", () => setTrail((t) => t.slice(0, -1))) : <View />}
            {small("Close", () => setTrail([]))}
          </View>
          <Pane key={JSON.stringify(side)} theme={theme} compact={layout.compact}>
            {side.kind === "function" ? (
              <FunctionCard theme={theme} id={side.id} open={(id) => show({ kind: "function", id })} openJob={(id) => show({ kind: "job", job: id })} beside={(workspaceId) => openBeside(workspaceId, side)}
                openDocument={(id) => show({ kind: "document", job: id, at: side.id })} showInData={() => showInData(side.id)} />
            ) : side.kind === "job" ? (
              <JobCard theme={theme} job={side.job} show={show} openAgent={navigation && ((agentId) => navigation.openAgent({ agentId }))} />
            ) : (
              <JobDocument theme={theme} job={side.job} at={side.at} open={(id) => show({ kind: "function", id })} />
            )}
          </Pane>
        </View>
      ) : null}
    </View>
  );
}

/** For a workspace that isn't in CodeLedger: adds its project, or lists the projects in its folder. */
function AddHere({ theme, workspaceId, pick }: Pick<PluginSurfaceProps, "theme"> & { workspaceId: string; pick: (project: number) => void }) {
  const here = useRpc(addHere), start = useRpc(startScan), queries = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["codeledger", "here", workspaceId], queryFn: async () => {
    const now = await here({ workspaceId, yes: false });
    if (!now.adding) for (const what of ["live", "browse"]) void queries.invalidateQueries({ queryKey: ["codeledger", what] }); // it may be in by now
    return now;
  }, refetchInterval: 1500 });
  const yes = useMutation({ mutationFn: async (folder?: string) => { if (folder) await start({ folder }); else await here({ workspaceId, yes: true }); }, onSuccess: () => queries.invalidateQueries({ queryKey: ["codeledger", "here", workspaceId] }) });
  // The one that was clicked opens by itself once it is in.
  const [wanted, setWanted] = useState<string>();
  const ready = data?.within.find((p) => p.folder === wanted)?.id;
  useEffect(() => { if (ready) pick(ready); }, [ready]);
  const text = { color: theme.colors.foreground }, muted = { color: theme.colors.foregroundMuted };
  const says = error?.message ?? yes.error?.message ?? data?.error, name = data?.folder.split("/").pop();
  const button = (label: string, spoken: string, go: () => void, off = false) => <Pressable accessibilityRole="button" accessibilityLabel={spoken} disabled={off} onPress={go} style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.surface2, opacity: off ? 0.5 : 1 }}><Text style={text}>{label}</Text></Pressable>;
  if (!data) return <Text style={muted}>{says ?? "Loading..."}</Text>;
  if (data.within.length) {
    return (
      <View style={{ gap: 4, paddingVertical: 12 }}>
        <Text style={[text, { fontSize: 16 }]}>Choose a project</Text>
        <Text style={[muted, { marginBottom: 8 }]}>These are the projects in {data.folder}. Adding one changes nothing in its code and uses no AI. Reading a Rust project runs its build scripts, as opening it in an editor does, so add one only if you trust its code.</Text>
        {says ? <Text style={text}>Error: {says}</Text> : null}
        {data.within.map((p) => (
          <View key={p.folder} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingVertical: 6 }}>
            <View style={{ flexShrink: 1 }}>
              <Text style={text}>{p.name}</Text>
              {p.adding || p.error ? <Text accessibilityLiveRegion="polite" style={muted}>{p.adding ? "Reading the code. A large project can take a few minutes." : `Couldn't be added: ${p.error}`}</Text> : null}
            </View>
            {p.id ? button("Open", `Open ${p.name}`, () => pick(p.id!)) : button(p.adding ? "Adding..." : p.error ? "Try again" : "Add", `Add ${p.name}`, () => { setWanted(p.folder); yes.mutate(p.folder); }, p.adding)}
          </View>
        ))}
      </View>
    );
  }
  return (
    <View style={{ gap: 12, paddingVertical: 12 }}>
      <Text accessibilityLiveRegion="polite" style={text}>{data.adding ? `Adding ${name}... A large project can take a few minutes.` : says ? `${name} couldn't be added: ${says}` : `${name} isn't in CodeLedger yet.`}</Text>
      <Text style={muted}>{data.runsCode ? "This is a Rust project. Reading it runs its build scripts, as opening it in an editor does, so add it only if you trust its code. Apart from that, adding" : "Adding"} changes nothing in the code and uses no AI.{"\n"}{data.folder}</Text>
      {data.adding ? null : button(says ? "Try again" : "Add this project", `Add ${name}`, () => yes.mutate(undefined), yes.isPending)}
    </View>
  );
}
