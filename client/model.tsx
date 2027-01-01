import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text } from "react-native";
import { checkModel, type LocalModel, modelSettings } from "../shared/model";
import { APP } from "../shared/names";

/** What the person calls the model on this PC. */
export function useModelName() {
  const s = useSettings(modelSettings);
  return (s.status === "ready" && (s.values.name || s.values.model)) || "Local model";
}

/** The model that writes the notes: where it is, and whether it works by itself. */
export function ModelSettings({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const settings = useSettings(modelSettings);
  const muted = { color: theme.colors.foregroundMuted };
  if (settings.status === "loading") return <Text style={muted}>Loading...</Text>;
  if (settings.status !== "ready") return <Text style={{ color: theme.colors.foreground }}>These settings can't be read: {String(settings.error)}</Text>;
  return <Form theme={theme} values={settings.values} save={(v) => settings.save({ ...settings.values, ...v }, settings.revision)} saving={settings.saving} saveError={settings.saveError ? String(settings.saveError) : ""} />;
}

const choices = (all: number[], now: number, label: (n: number) => string) => [...new Set([...all, now])].sort((a, b) => a - b).map((n) => ({ label: label(n), value: String(n) }));

function Form({ theme, values, save, saving, saveError }: Pick<PluginSurfaceProps, "theme"> & { values: LocalModel; save(v: Partial<LocalModel>): Promise<boolean>; saving: boolean; saveError: string }) {
  const [draft, setDraft] = useState<Partial<LocalModel>>({});
  const now = { ...values, ...draft };
  const set = (v: Partial<LocalModel>) => setDraft((d) => ({ ...d, ...v }));
  const ask = useRpc(checkModel);
  const check = useMutation({
    mutationFn: () => ask({ url: now.url }),
    onSuccess: ({ models }) => { if (models.length && !models.includes(now.model)) set({ model: models[0]! }); },
  });
  const host = /^(?:https?:\/\/)?(\[[^\]]*\]|[^/:]+)/.exec(now.url.trim())?.[1] ?? "", away = !!host && !/^(localhost|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(host);
  const found = check.data?.models ?? [];
  const says = check.isPending ? "Looking..." : check.error?.message ?? check.data?.error ?? (check.data ? `Found ${found.length} ${found.length === 1 ? "model" : "models"}.` : "Looks for a running server at this address.");
  const changed = (Object.keys(draft) as (keyof LocalModel)[]).some((k) => draft[k] !== values[k]);
  const store = async () => { if (await save(draft)) setDraft({}); };
  return (
    <>
      <SettingsSection title="Automatic notes">
        <SettingsCard>
          <SettingsSwitch label="Write notes by itself" hint={`The model on this PC writes missing notes and renews them when code has changed, one after the other until all are done. It waits while an agent works in that project. For all projects in ${APP} that have at least one note. It gets code as text and sends notes back: it can't run commands or open files. Uses no Claude tokens.`} value={values.auto} disabled={saving} onValueChange={(auto) => void save({ auto })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Model on this PC: writes all notes">
        <SettingsCard>
          <SettingsInput label="Address" hint="Ollama: http://127.0.0.1:11434. LM Studio: http://127.0.0.1:1234. llama.cpp: http://127.0.0.1:8080. Your code is sent to this address." initialValue={values.url} onChangeText={(url) => set({ url })} />
          {away ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.statusWarning, paddingHorizontal: 16, paddingBottom: 12 }}>{host} is not this PC. All code that gets notes is sent there. Use it only if that computer is yours.</Text> : null}
          <SettingsAction label="Connection" hint={says} actionLabel="Find models" disabled={check.isPending || !now.url.trim()} onPress={() => check.mutate()} />
          {found.length ? <SettingsSelect label="Model" value={now.model} options={found.map((m) => ({ label: m, value: m }))} onValueChange={(model) => set({ model })} />
            : <SettingsInput label="Model" hint="Press Find models to choose from a list." initialValue={values.model} onChangeText={(model) => set({ model })} />}
          <SettingsInput label="Name" hint="What this model is called in the menus. Optional." initialValue={values.name} onChangeText={(name) => set({ name })} />
          <SettingsAction label={changed ? "You have unsaved changes" : "Saved"} error={saveError || undefined} actionLabel="Save" disabled={!changed || saving} onPress={() => void store()} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="How notes are written">
        <SettingsCard>
          <SettingsSelect label="Functions per request" hint="Fewer: more careful, and slower. More: faster, but a small model may skip some or mix them up. Counts from the next note, like all of these." value={String(values.functions)} options={choices([5, 10, 15, 20, 30], values.functions, (n) => String(n))} disabled={saving} onValueChange={(n) => void save({ functions: Number(n) })} />
          <SettingsSelect label="Code per request" hint="The request ends at whichever limit comes first. It must fit in your model's context, with room for the answer." value={String(values.code)} options={choices([10_000, 25_000, 50_000, 100_000], values.code, (n) => `${n.toLocaleString()} characters`)} disabled={saving} onValueChange={(n) => void save({ code: Number(n) })} />
          <SettingsSwitch label="Check each note against the code" hint="The model reads its own notes again and corrects what the code doesn't show. Off is faster, with more mistakes." value={values.check} disabled={saving} onValueChange={(check) => void save({ check })} />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
