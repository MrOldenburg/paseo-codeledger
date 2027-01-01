import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { explained, linkable } from "../shared/names";

type Theme = PluginSurfaceProps["theme"];

/** The one to press first is filled; what ends or deletes something is only text. */
export function Button({ theme, label, spoken, kind = "plain", off, onPress }: { theme: Theme; label: string; /** For a screen reader, when the label alone doesn't say it. */ spoken?: string; kind?: "main" | "plain" | "quiet"; off?: boolean; onPress: () => void }) {
  const c = theme.colors;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={spoken ?? label} accessibilityState={{ disabled: !!off }} disabled={off} onPress={onPress}
      style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: kind === "quiet" ? 8 : 14, borderRadius: 8, borderWidth: 1, borderColor: kind === "plain" ? c.border : "transparent", backgroundColor: kind === "main" ? c.accent : kind === "plain" ? c.surface2 : "transparent", opacity: off ? 0.5 : 1 }}>
      <Text style={{ color: kind === "main" ? c.accentForeground : kind === "plain" ? c.foreground : c.foregroundMuted, fontWeight: kind === "main" ? "600" : "400" }}>{label}</Text>
    </Pressable>
  );
}
export const Row = ({ children }: { children: ReactNode }) => <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</View>;

/** One of several choices. */
export const Choice = ({ theme, label, on, onPress }: { theme: Theme; label: string; on: boolean; onPress: () => void }) => (
  <Pressable accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: on }} onPress={onPress} style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, borderWidth: 1, borderColor: on ? theme.colors.accent : theme.colors.border, backgroundColor: on ? theme.colors.surface2 : "transparent" }}>
    <Text style={{ color: on ? theme.colors.foreground : theme.colors.foregroundMuted }}>{label}</Text>
  </Pressable>
);

export const some = (n: number, of = "functions") => `${n.toLocaleString()} ${n === 1 ? of.slice(0, -1) : of}`;
/** How far a row of notes is. */
export function Progress({ theme, p }: { theme: Theme; p: { of: string; done: number; total: number; failed: number } }) {
  const part = (n: number, color: string) => <View style={{ width: `${(100 * n) / Math.max(1, p.total)}%`, backgroundColor: color }} />;
  return (
    <View style={{ gap: 6 }}>
      <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: p.total, now: p.done }} style={{ flexDirection: "row", height: 6, borderRadius: 3, overflow: "hidden", backgroundColor: theme.colors.surface2 }}>{part(p.done, theme.colors.accent)}{part(p.failed, theme.colors.statusWarning)}</View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{p.done.toLocaleString()} of {some(p.total, p.of)}{p.failed ? ` · ${p.failed.toLocaleString()} didn't work out` : ""}</Text>
    </View>
  );
}

/** A part of a page: a line above it, a heading, and room around it. With `folds` it can be shut. */
export function Section({ theme, title, detail, folds, first = true, children }: { theme: Theme; title: string; detail?: string; folds?: boolean; first?: boolean; children?: () => ReactNode }) {
  const [open, setOpen] = useState(first);
  const heading = (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
      <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "600" }}>{title}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, flex: 1 }}>{detail}</Text>
      {folds && children ? <Text style={{ color: theme.colors.foregroundMuted }}>{open ? "Hide" : "Show"}</Text> : null}
    </View>
  );
  return (
    <View style={{ borderTopWidth: 1, borderColor: theme.colors.border, paddingTop: 16, marginTop: 8, gap: 12 }}>
      {folds && children ? <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}>{heading}</Pressable> : heading}
      {children && (open || !folds) ? children() : null}
    </View>
  );
}

/** A small fact, such as a version. */
export const Fact = ({ theme, children }: { theme: Theme; children: ReactNode }) => (
  <View style={{ backgroundColor: theme.colors.surface2, borderRadius: 6, paddingVertical: 3, paddingHorizontal: 8 }}><Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{children}</Text></View>
);

/** What a function does, why it exists and what to watch out for, each on its own. */
export function Explanation({ theme, text }: { theme: Theme; text: string }) {
  const e = explained(text);
  if (!e) return <Markdown>{linkable(text)}</Markdown>;
  const label = (name: string, color: string) => <Text accessibilityRole="header" style={{ color, fontSize: 13, fontWeight: "600" }}>{name}</Text>;
  return (
    <View style={{ gap: 18 }}>
      <View style={{ gap: 6 }}>{label("What it does", theme.colors.foregroundMuted)}<Markdown>{linkable(e.what)}</Markdown></View>
      <View style={{ gap: 6 }}>{label("Why it exists", theme.colors.foregroundMuted)}<Markdown>{linkable(e.why)}</Markdown></View>
      {e.watch ? (
        <View style={{ gap: 8, backgroundColor: theme.colors.surface1, borderLeftWidth: 3, borderColor: theme.colors.statusWarning, borderRadius: 4, padding: 14 }}>
          {label("Watch out", theme.colors.statusWarning)}
          <Markdown>{linkable(e.watch)}</Markdown>
        </View>
      ) : null}
    </View>
  );
}
