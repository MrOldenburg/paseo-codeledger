import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Markdown, SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { DocumentPanel, FunctionPanel, JobTab } from "./client/document";
import { LedgerScreen, type Side } from "./client/ledger";
import { ModelSettings } from "./client/model";
import { LedgerPill, LedgerToggle, NotesPill } from "./client/switch";
import { openTab } from "./client/tabs";
import { APP, linkable, NAME } from "./shared/names";

function LedgerItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="ListChecks"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  // One tab for each function, document and job. Opening one again goes to its tab.
  client.addWorkspacePanel({ id: "document", title: "Document", icon: "FileText", params: z.object({ job: z.number(), at: z.number().optional() }), identity: (p) => `${p.job}`, Component: DocumentPanel });
  client.addWorkspacePanel({ id: "function", title: "Function", icon: "Braces", params: z.object({ id: z.number().optional(), name: z.string().optional() }), identity: (p) => `${p.id ?? p.name ?? ""}`, Component: FunctionPanel });
  client.addWorkspacePanel({ id: "job", title: "Notes written", icon: "ListTree", params: z.object({ job: z.number() }), identity: (p) => `${p.job}`, Component: JobTab });
  const openBeside = (workspaceId: string, side: Side) => openTab(client.workspaceLayout(workspaceId), side);
  // All of it beside the chat. What is clicked there opens in the second window.
  const Beside = ({ params, ...props }: PluginWorkspacePanelProps<{ function?: number }>) => <LedgerScreen {...props} layout={{ ...props.layout, compact: true }} params={params.function ? { function: String(params.function) } : {}} openBeside={openBeside} />;
  client.addWorkspacePanel({ id: "ledger", title: APP, icon: "ListChecks", params: z.object({ function: z.number().optional() }), identity: () => "one", locations: ["workspace"], Component: Beside });
  // One click from any chat. Buttons belong to a workspace, so each one gets its own.
  const buttons = new Map<string, { remove(): void }>();
  const openLedger = (id: string) => {
    const tabs = client.workspaceLayout(id);
    const tab = tabs.open({ panelId: "ledger" }, { placement: { type: "beside" } });
    if (tabs.get().panes.find((p) => p.id === tab.paneId)?.kind === "explorer") { tabs.move(tab.tabId, { type: "beside" }); tabs.focus(tab.tabId); } // left there by an older version
  };
  const button = (id: string) => {
    if (!buttons.has(id)) buttons.set(id, client.addHeaderButton({ id: "ledger", workspaceId: id, button: { title: `Open ${APP} as a tab beside the chat`, label: APP, icon: "ListChecks", behavior: { kind: "action", onPress: () => openLedger(id) } } }));
  };
  const stopButtons = client.paseo.workspaces.subscribe((u) => {
    if (u.kind === "upsert") button(u.workspace.id);
    else { buttons.get(u.id)?.remove(); buttons.delete(u.id); }
  });
  void client.paseo.workspaces.list().then(({ entries }) => entries.forEach((w) => button(w.id)), () => {}); // without it there's still the + of the side panel
  function Screen(props: PluginScreenProps) {
    return (
      <LedgerScreen
        {...props}
        openBeside={(workspaceId, side) => {
          openBeside(workspaceId, side);
          props.navigation?.openWorkspace({ workspaceId });
        }}
      />
    );
  }
  client.addComposerPillItem({ id: "ledger", title: APP, Component: (props) => <LedgerPill {...props} openHere={() => openLedger(props.workspaceId)} /> });
  client.addComposerPillItem({ id: "notes", title: "Auto notes", Component: NotesPill });
  client.addSettingsScreen({ id: "model", title: "Local model", icon: "NotebookPen", Component: ModelSettings });
  client.addComposerItem({ id: "ledger", Component: LedgerToggle });
  // The number of a function, wherever an agent or a person writes it.
  client.addMarkdownMatcher({ id: "function", pattern: /\bfn_\d+\b/, style: { underline: true }, onPress: (c) => {
    const id = c.match.text.slice(3);
    // In a chat it opens beside it, so the chat stays in sight.
    if ("workspace" in c && c.workspace) openBeside(c.workspace.id, { kind: "function", id: Number(id) });
    else c.openScreen({ screenId: "main", params: { function: id } });
  } });
  client.addTimelineTransformer({ id: "names", query: { itemType: "assistant_message" }, transform: ({ item, phase }) => {
    const text = phase === "complete" ? linkable(item.text) : item.text;
    return text === item.text ? undefined : { items: [{ type: "plugin", kind: "named", version: 1, data: { text } }] };
  } });
  client.addTimelineRenderer({ kind: "named", version: 1, schema: z.object({ text: z.string() }), Component: ({ item, workspaceId }) => <Markdown workspace={workspaceId}>{item.data.text}</Markdown> });
  // A function's name works too. It is looked up when clicked.
  client.addMarkdownMatcher({ id: "name", pattern: NAME, style: { underline: true }, onPress: (c) => {
    if ("workspace" in c && c.workspace) client.workspaceLayout(c.workspace.id).open({ panelId: "function", params: { name: c.match.text } }, { placement: { type: "beside" } });
    else c.openScreen({ screenId: "main", params: { tab: "home" } });
  } });
  client.addScreen({ id: "main", title: APP, Component: Screen });
  client.addCommandCenterItem({ id: "find", title: `${APP}: find a function`, icon: "Search", keywords: ["code", "lookup", "documentation"], context: "global", onSelect: (c) => c.openScreen({ screenId: "main", params: { tab: "home" } }) });
  client.addSidebarHeaderItem({ id: "main", title: APP, Component: LedgerItem });
  return () => { stopButtons(); buttons.forEach((b) => b.remove()); };
}
