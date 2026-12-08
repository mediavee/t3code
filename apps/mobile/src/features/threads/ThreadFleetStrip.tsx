import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { threadFleetAtom } from "../../state/threads";
import { useOpenThreadLink } from "./useOpenThreadLink";
import { useThreadFleetLabels } from "./useThreadFleetLabels";

/** Where the children this thread started stand, so nobody has to ask. */
export function ThreadFleetStrip({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const fleet = useAtomValue(threadFleetAtom(threadRef));
  const labels = useThreadFleetLabels(fleet);
  const gt = useGT();
  if (threadRef === null || fleet === null || labels === null) return null;
  return (
    <View
      accessibilityLabel={gt`Child threads`}
      className={cn(
        "flex-row flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
    >
      {fleet.firstBlocked !== null && labels.waiting !== null ? (
        <WaitingChip via={threadRef} child={fleet.firstBlocked} label={labels.waiting} />
      ) : null}
      {labels.counts.map((label) => (
        <Text key={label} className="text-xs text-foreground-muted">
          {label}
        </Text>
      ))}
    </View>
  );
}

function WaitingChip(props: {
  readonly via: ScopedThreadRef;
  readonly child: ScopedThreadRef;
  readonly label: string;
}) {
  const openThread = useOpenThreadLink(props.via.environmentId);
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={{ top: 8, bottom: 8 }}
      className="rounded-full border border-warning-border bg-warning px-2.5 py-1"
      onPress={() => openThread(props.child)}
    >
      <Text className="text-xs text-warning-foreground">{props.label}</Text>
    </Pressable>
  );
}
