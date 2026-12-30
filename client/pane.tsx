import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import { ScrollView, View } from "react-native";

type Theme = PluginSurfaceProps["theme"];
const Scroll = createContext<(target: View) => void>(() => {});

/** A scrolling half of the screen, which can be told to go to a place in it. */
export function Pane({ theme, compact, children }: { theme: Theme; compact: boolean; children: ReactNode }) {
  const scroll = useRef<ScrollView>(null);
  const content = useRef<View>(null);
  return (
    <Scroll.Provider value={(target) => { if (content.current) target.measureLayout(content.current, (_x, y) => scroll.current?.scrollTo({ y: Math.max(0, y - 80), animated: true }), () => {}); }}>
      <ScrollView ref={scroll} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <View ref={content} style={{ padding: compact ? 16 : 24, gap: 12 }}>{children}</View>
      </ScrollView>
    </Scroll.Provider>
  );
}

/** What somebody was sent to: it is marked, and scrolled to once it has appeared. */
export function Spot({ theme, on, children }: { theme: Theme; on: boolean; children: ReactNode }) {
  const place = useRef<View>(null);
  const go = useContext(Scroll);
  useEffect(() => {
    if (!on) return;
    const timer = setTimeout(() => place.current && go(place.current), 250); // the text above it needs a moment to get its height
    return () => clearTimeout(timer);
  }, [on]);
  return <View ref={place} style={on ? { backgroundColor: theme.colors.surface2, borderRadius: 6, paddingHorizontal: 6, marginHorizontal: -6 } : undefined}>{children}</View>;
}
