import { type PluginComposerPillItemProps, useAgent, useComposer, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, Toggle } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { modelSettings } from "../shared/model";
import { APP, OFF } from "../shared/names";
import { projectAt } from "../shared/project";

/** Above the chat box: whether this chat uses CodeLedger. A click turns it on or off for this chat only. */
export function LedgerPill({ agentId, openHere }: PluginComposerPillItemProps & { openHere: () => void }) {
  const paseo = usePaseo(), find = useRpc(projectAt);
  const agent = useAgent(agentId, (a) => ({ cwd: a.cwd, status: a.status, off: a.metadata[OFF] === true || !!a.labels["codeledger/off"], fixed: !!a.labels["codeledger/off"], job: !!a.labels["codeledger/job"] }));
  const cwd = agent?.cwd ?? "";
  const { data } = useQuery({ queryKey: ["ledger-at", cwd], queryFn: () => find({ cwd }), enabled: !!cwd, refetchInterval: (q) => (q.state.data?.name ? 30_000 : 5000) });
  if (!agent || !data) return null;
  if (!data.name) return <ComposerPill icon="ListX" label={`${APP}: add a project`} title={`This chat's folder isn't in ${APP}. Click to add its project.`} onPress={openHere} />;
  const busy = agent.status === "running" || agent.status === "initializing";
  const off = agent.off && !agent.job; // a job always uses it
  const turn = async () => {
    const ref = paseo.agents.ref(agentId);
    await ref.setMetadata({ [OFF]: agent.off ? null : true });
    if (agent.status !== "closed") await ref.reload(); // a closed one reads it when it opens
  };
  return (
    <ComposerPill icon={off ? "ListX" : "ListChecks"} label={`${APP} ${off ? "off" : "on"}`} disabled={busy || agent.fixed || agent.job}
      title={agent.job ? `${APP} started this chat to write notes, and always uses it there.` : busy ? `${APP} can be switched when this turn is over` : off ? `This chat reads files itself. Click to let it look things up in ${APP}.` : `This chat looks up ${data.name} in ${APP}. Click to turn it off for this chat.`} onPress={turn} />
  );
}

/** Beside it: whether the model on this PC renews the notes by itself. One switch for all chats and projects. */
export function NotesPill({ agentId, openScreen }: PluginComposerPillItemProps) {
  const find = useRpc(projectAt), settings = useSettings(modelSettings);
  const cwd = useAgent(agentId, (a) => a.cwd) ?? "";
  const { data } = useQuery({ queryKey: ["ledger-at", cwd], queryFn: () => find({ cwd }), enabled: !!cwd, refetchInterval: 30_000 });
  if (!data?.name || settings.status !== "ready") return null;
  const { auto, model, name } = settings.values, who = name || model;
  if (!model) return <ComposerPill icon="NotebookPen" label="Auto notes: set up" title="Choose the model on this PC that writes the notes" onPress={() => openScreen({ screenId: "main", params: { tab: "setup" } })} />;
  return (
    <ComposerPill icon={auto ? "NotebookPen" : "NotebookText"} label={`Auto notes ${auto ? "on" : "off"}`} disabled={settings.saving}
      title={auto ? `${who} renews the notes after code has changed. Click to turn it off for all chats.` : `Notes stay as they are when code changes. Click to have ${who} renew them, for all chats.`}
      onPress={async () => { if (!(await settings.save({ ...settings.values, auto: !auto }, settings.revision))) throw new Error("This couldn't be saved. Try again."); }} />
  );
}

/** The same switch for a chat that doesn't exist yet. */
export function LedgerToggle() {
  const composer = useComposer();
  if (composer.context === "agent") return null; // the pill
  const on = composer.agent.metadata[OFF] !== true;
  return <Toggle title={`${APP} ${on ? "on" : "off"}`} icon={on ? "ListChecks" : "ListX"} value={on} onValueChange={({ value }) => composer.setMetadata({ [OFF]: value ? null : true })} />;
}
