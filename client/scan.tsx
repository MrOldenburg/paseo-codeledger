import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { browseCode } from "../shared/job";
import { modelSettings } from "../shared/model";
import { ago } from "../shared/names";
import { readScan, removeProject, startScan } from "../shared/project";
import { useWrite } from "./home";
import { Button, Row } from "./parts";
import type { Project } from "./trees";

const KEY = ["codeledger", "scan"];

function Redo({ theme, project, off, follow }: Pick<PluginSurfaceProps, "theme"> & { project: Project; off: boolean; follow: () => void }) {
  const write = useWrite(project, follow);
  return <><Button theme={theme} label={write.isPending ? "Starting..." : "Redo all notes"} spoken={`Redo all notes of ${project.name}`} off={off || write.isPending} onPress={() => write.mutate({ full: true })} />{write.error ? <Text style={{ color: theme.colors.foreground }}>Error: {write.error.message}</Text> : null}</>;
}

export function ScanPanel({ theme, follow }: Pick<PluginSurfaceProps, "theme"> & { /** Shows the notes of this project being written. */ follow: (project: number) => void }) {
  const read = useRpc(readScan);
  const start = useRpc(startScan);
  const queries = useQueryClient(), model = useSettings(modelSettings);
  const browse = useRpc(browseCode);
  const [typed, setTyped] = useState("");
  const scan = useQuery({ queryKey: KEY, queryFn: () => read({}), refetchInterval: (q) => (q.state.data?.running ? 1000 : false) });
  const projects = useQuery({ queryKey: ["codeledger", "browse", undefined, undefined, scan.data?.last], queryFn: () => browse({}), placeholderData: (before) => before }).data ?? [];
  // Home and Code show what was just read.
  useEffect(() => { if (scan.data?.last) for (const what of ["browse", "home"]) void queries.invalidateQueries({ queryKey: ["codeledger", what] }); }, [scan.data?.last]);
  const run = useMutation({ mutationFn: (folder: string) => start({ folder }), onSuccess: (state) => { setTyped(""); queries.setQueryData(KEY, state); } });
  const forget = useRpc(removeProject);
  const [leaving, setLeaving] = useState<number>();
  const remove = useMutation({ mutationFn: (project: number) => forget({ project }), onSuccess: () => { setLeaving(undefined); void queries.invalidateQueries({ queryKey: ["codeledger"] }); } });
  const busy = run.isPending || scan.data?.running === true;
  const off = run.isPending || !typed.trim();
  const error = run.error?.message ?? scan.error?.message ?? scan.data?.error;
  const last = scan.data?.last;
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const box = { padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };

  return (
    <SettingsSection title="Projects">
    <View style={{ gap: 12 }}>
      {projects.map((p) => (
        <View key={p.id} style={[box, { gap: 8, borderColor: leaving === p.id ? theme.colors.statusWarning : theme.colors.border }]}>
          <View style={{ gap: 2 }}>
            <Text style={[text, { fontWeight: "600" }]}>{p.name}</Text>
            <Text style={muted}>{p.detail} · {(p.n ?? 0).toLocaleString()} functions, {(p.told ?? 0).toLocaleString()} explained · read {ago(p.at ?? 0)}</Text>
            <Text style={[muted, { fontSize: 12 }]}>{p.folder}</Text>
          </View>
          {leaving === p.id ? (
            <>
              <Text style={text}>Remove {p.name} from CodeLedger? Its notes, documents and history are deleted for good. Your code stays as it is.</Text>
              {remove.error ? <Text style={text}>Error: {remove.error.message}</Text> : null}
              <Row><Button theme={theme} label="Keep it" kind="main" onPress={() => setLeaving(undefined)} /><Button theme={theme} label={remove.isPending ? "Removing..." : "Remove for good"} off={remove.isPending} onPress={() => remove.mutate(p.id)} /></Row>
            </>
          ) : (
            <Row>
              <Button theme={theme} label={busy && scan.data?.folder === p.folder ? "Reading..." : "Update code list"} spoken={`Update the code list of ${p.name}`} off={busy} onPress={() => run.mutate(p.folder!)} />
              {model.status === "ready" && model.values.model ? <Redo theme={theme} project={p} off={busy} follow={() => follow(p.id)} /> : null}
              <Button theme={theme} label="Remove" spoken={`Remove ${p.name}`} kind="quiet" off={busy} onPress={() => { remove.reset(); setLeaving(p.id); }} />
            </Row>
          )}
        </View>
      ))}
      {scan.data?.adding.map((a) => (
        <View key={a.folder} style={[box, { gap: 2 }]}>
          <Text style={[text, { fontWeight: "600" }]}>{a.name}</Text>
          <Text style={muted}>{a.seconds === null ? "Added. Its code is read after the one before it." : `Added. Reading its code, ${a.seconds < 60 ? `${a.seconds} s` : `${Math.floor(a.seconds / 60)} min ${a.seconds % 60} s`} so far. A large project takes a few minutes. You can leave this page.`}</Text>
          <Text style={[muted, { fontSize: 12 }]}>{a.folder}</Text>
        </View>
      ))}
      {scan.data?.offered.length ? <Text style={[muted, { marginTop: 4 }]}>Also in Paseo</Text> : null}
      {scan.data?.offered.map((o) => (
        <View key={o.folder} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flexShrink: 1 }}><Text style={text}>{o.name}</Text><Text style={[muted, { fontSize: 12 }]}>{o.folder}</Text></View>
          <Button theme={theme} label="Add" spoken={`Add ${o.name}`} off={run.isPending} onPress={() => run.mutate(o.folder)} />
        </View>
      ))}
      <TextInput accessibilityLabel="Project folder" value={typed} placeholder="Add another folder, such as ~/Projects/my-app" placeholderTextColor={theme.colors.foregroundMuted} onChangeText={setTyped} autoCapitalize="none" autoCorrect={false} style={[text, box]} />
      <Button theme={theme} label="Add project" off={off} onPress={() => run.mutate(typed)} />
      <Text style={muted}>When code has changed, in a chat or in another program, its list is updated by itself. That changes nothing in the code and uses no AI. Adding or updating a Rust project by a click lets its build scripts run from then on, as an editor does: do that only if you trust its code. Everything is kept in {scan.data?.storage ?? "..."}.</Text>
      {error ? <Text style={text}>Error: {error}</Text> : null}
      {last && !busy ? (
        <Text style={text}>
          {last.name} ({last.languages}): {last.functions} functions, {last.links} links, {last.changed} new or changed, {last.unused} possibly unused ({last.seconds.toFixed(1)} s)
        </Text>
      ) : null}
      {!busy ? last?.notes.map((n) => <Text key={n} style={muted}>{n}</Text>) : null}
    </View>
    </SettingsSection>
  );
}
