import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { browseCode } from "../shared/job";
import { modelSettings } from "../shared/model";
import { ago } from "../shared/names";
import { allowNotes, readScan, removeProject, startScan, waitingNotes } from "../shared/project";
import { FullPass } from "./home";

const KEY = ["codeledger", "scan"];

export function ScanPanel({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const read = useRpc(readScan);
  const start = useRpc(startScan);
  const queries = useQueryClient(), model = useSettings(modelSettings);
  const browse = useRpc(browseCode);
  const [typed, setTyped] = useState("");
  const scan = useQuery({ queryKey: KEY, queryFn: () => read({}), refetchInterval: (q) => (q.state.data?.running ? 1000 : false) });
  const projects = useQuery({ queryKey: ["codeledger", "browse", undefined, undefined, scan.data?.last], queryFn: () => browse({}) }).data ?? [];
  const run = useMutation({ mutationFn: (folder: string) => start({ folder }), onSuccess: (state) => { setTyped(""); queries.setQueryData(KEY, state); } });
  const waits = useRpc(waitingNotes), allow = useRpc(allowNotes);
  const waiting = useQuery({ queryKey: ["codeledger", "waiting"], queryFn: () => waits({}), refetchInterval: 10_000 }).data ?? [];
  const yes = useMutation({ mutationFn: (project: number) => allow({ project }), onSuccess: () => queries.invalidateQueries({ queryKey: ["codeledger", "waiting"] }) });
  const forget = useRpc(removeProject);
  const [leaving, setLeaving] = useState<number>();
  const remove = useMutation({ mutationFn: (project: number) => forget({ project }), onSuccess: () => { setLeaving(undefined); void queries.invalidateQueries({ queryKey: ["codeledger"] }); } });
  const busy = run.isPending || scan.data?.running === true;
  const off = busy || !typed.trim();
  const error = run.error?.message ?? scan.error?.message ?? scan.data?.error;
  const last = scan.data?.last;
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const box = { padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };

  return (
    <View style={{ gap: 8 }}>
      <Text style={[text, { fontSize: 16 }]}>Projects</Text>
      {projects.map((p) => (
        <View key={p.id} style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flexShrink: 1 }}>
            <Text style={text}>{p.name}</Text>
            <Text style={muted}>{p.detail} · {(p.n ?? 0).toLocaleString()} functions, {(p.told ?? 0).toLocaleString()} explained · scanned {ago(p.at ?? 0)}{"\n"}{p.folder}</Text>
            {waiting.filter((w) => w.project === p.id).map((w) => (
              <Text key={w.project} style={text}>{w.functions} functions changed at once. <Text accessibilityRole="button" onPress={() => yes.mutate(w.project)} style={{ textDecorationLine: "underline" }}>Write their notes</Text></Text>
            ))}
          </View>
          {leaving === p.id ? null : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${p.name}`} disabled={busy} onPress={() => { remove.reset(); setLeaving(p.id); }} style={{ padding: 12 }}><Text style={muted}>Remove</Text></Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={`Scan ${p.name} again`} disabled={busy} onPress={() => run.mutate(p.folder!)} style={box}>
                <Text style={text}>{busy && scan.data?.folder === p.folder ? "Scanning..." : "Scan again"}</Text>
              </Pressable>
            </View>
          )}
          </View>
          {leaving !== p.id && model.status === "ready" && model.values.model ? <FullPass theme={theme} folder={p.folder!} /> : null}
          {leaving === p.id ? (
            <View style={[box, { gap: 10, borderColor: theme.colors.statusWarning }]}>
              <Text style={text}>Remove {p.name} from CodeLedger? Its notes, documents and job history are deleted for good. Your code stays as it is.</Text>
              {remove.error ? <Text style={text}>Error: {remove.error.message}</Text> : null}
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable accessibilityRole="button" onPress={() => setLeaving(undefined)} style={box}><Text style={text}>Keep it</Text></Pressable>
                <Pressable accessibilityRole="button" disabled={remove.isPending} onPress={() => remove.mutate(p.id)} style={box}><Text style={{ color: theme.colors.statusWarning }}>{remove.isPending ? "Removing..." : "Remove for good"}</Text></Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ))}
      {scan.data?.offered.length ? <Text style={[muted, { marginTop: 4 }]}>Also in Paseo</Text> : null}
      {scan.data?.offered.map((o) => (
        <View key={o.folder} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flexShrink: 1 }}><Text style={text}>{o.name}</Text><Text style={muted}>{o.folder}</Text></View>
          <Pressable accessibilityRole="button" accessibilityLabel={`Add ${o.name}`} disabled={busy} onPress={() => run.mutate(o.folder)} style={box}><Text style={text}>Add</Text></Pressable>
        </View>
      ))}
      <TextInput accessibilityLabel="Project folder" value={typed} placeholder="Add another folder, such as ~/Projects/my-app" placeholderTextColor={theme.colors.foregroundMuted} onChangeText={setTyped} autoCapitalize="none" autoCorrect={false} style={[text, box]} />
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: off }}
        disabled={off}
        onPress={() => run.mutate(typed)}
        style={[box, { alignSelf: "flex-start" }]}
      >
        <Text style={text}>{busy ? "Scanning..." : "Add and scan"}</Text>
      </Pressable>
      <Text style={muted}>When code has changed, in a chat or in another program, its project is scanned again by itself. Scanning changes nothing in the code and uses no AI. Everything is kept in {scan.data?.storage ?? "..."}.</Text>
      {error ? <Text style={text}>Error: {error}</Text> : null}
      {last && !busy ? (
        <Text style={text}>
          {last.name} ({last.languages}): {last.functions} functions, {last.links} links, {last.changed} new or changed, {last.unused} possibly unused ({last.seconds.toFixed(1)} s)
        </Text>
      ) : null}
      {!busy ? last?.notes.map((n) => <Text key={n} style={muted}>{n}</Text>) : null}
    </View>
  );
}
