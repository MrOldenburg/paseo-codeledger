import { type PluginWorkspaceLayout, useWorkspaceLayout } from "@getpaseo/plugin/client";
import type { Show, Side } from "./ledger";

/** Everything somebody clicks beside a chat opens here: as a tab of the second window. Neither the chat nor what they were reading goes away. */
export function openTab(tabs: PluginWorkspaceLayout, side: Side) {
  const { kind, ...params } = side;
  tabs.open({ panelId: kind, params }, { placement: { type: "beside" } });
}
export const useShow = (workspaceId: string): Show => { const tabs = useWorkspaceLayout(workspaceId); return (side) => openTab(tabs, side); };
