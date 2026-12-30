import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { explained, linkable } from "../shared/names";

type Theme = PluginSurfaceProps["theme"];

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
