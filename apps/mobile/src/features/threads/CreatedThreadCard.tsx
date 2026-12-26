import { isCreatedThreadItem } from "@t3tools/contracts";
import {
  createdThreadTarget,
  createdTaskNumber,
} from "@t3tools/client-runtime/club-task-presentation";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, StyleSheet, View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell } from "../../state/entities";
import { clubTaskTitle } from "../club/clubTaskPresentation";
import { useClubMobilePalette } from "../club/clubTheme";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function CreatedThreadCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly resourceSummary?: boolean | undefined;
  readonly clubConversation?: boolean | undefined;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const resolveText = useMessages();
  const palette = useClubMobilePalette();
  const openLinkedThread = useOpenLinkedThread();
  const { item } = props.projectedItem;
  const target = isCreatedThreadItem(item) ? createdThreadTarget(item, props.environmentId) : null;
  const thread = useQuietThreadShell(target && "threadId" in target ? target : null);
  if (!isCreatedThreadItem(item) || !target) return null;
  const isTask = item.externalTask !== undefined || thread?.club?.kind === "task";
  const rawTitle =
    thread?.title?.trim() ||
    item.title?.trim() ||
    (isTask ? gt("Untitled task") : gt("Created thread"));
  const title = clubTaskTitle(rawTitle, createdTaskNumber(item, thread), resolveText);
  const actionLabel = isTask ? gt("Open task") : gt("Open chat");
  const accessibleLabel = isTask
    ? gt("Open task “{title}”", { title })
    : gt("Open {title}", { title });
  const symbolName: AppSymbolName = isTask
    ? { ios: "checklist", android: "check" }
    : "bubble.left.and.bubble.right";

  const open = () => {
    void Haptics.selectionAsync();
    openLinkedThread(target);
  };

  if (props.resourceSummary) {
    return (
      <View
        style={
          props.clubConversation
            ? { width: "100%", marginBottom: 14 }
            : { marginBottom: 14, paddingHorizontal: 4 }
        }
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibleLabel}
          onPress={open}
          testID={`created-thread-card:${item.targetThreadId}`}
          className="flex-row items-center gap-3 active:opacity-80"
          style={
            props.clubConversation
              ? [
                  styles.clubCard,
                  {
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                  },
                ]
              : styles.defaultCard
          }
        >
          <View
            style={[
              styles.iconSlot,
              props.clubConversation ? { backgroundColor: palette.surfaceOverlay } : undefined,
            ]}
            className={props.clubConversation ? undefined : "bg-muted"}
          >
            <SymbolView
              name={symbolName}
              size={16}
              weight="medium"
              tintColor={props.clubConversation ? palette.body : props.iconColor}
              type="monochrome"
            />
          </View>
          <Text
            numberOfLines={2}
            className={
              props.clubConversation
                ? "min-w-0 flex-1 font-t3-medium text-sm leading-5"
                : "min-w-0 flex-1 font-t3-medium text-sm leading-5 text-foreground"
            }
            style={props.clubConversation ? { color: palette.ink } : undefined}
          >
            {title}
          </Text>
          <View
            style={[
              styles.actionPill,
              props.clubConversation
                ? {
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                  }
                : undefined,
            ]}
            className={props.clubConversation ? undefined : "border-border bg-card-alt"}
          >
            <Text
              numberOfLines={1}
              className={
                props.clubConversation
                  ? "font-t3-medium text-xs"
                  : "font-t3-medium text-xs text-foreground"
              }
              style={props.clubConversation ? { color: palette.ink } : undefined}
            >
              {actionLabel}
            </Text>
          </View>
        </Pressable>
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibleLabel}
      onPress={open}
      testID={`created-thread-row:${item.targetThreadId}`}
      className="mb-1 min-h-8 flex-row items-center gap-2 px-1 py-1 active:opacity-70"
    >
      <View className="h-6 w-6 shrink-0 items-center justify-center">
        <SymbolView
          name={symbolName}
          size={14}
          weight="medium"
          tintColor={props.iconColor}
          type="monochrome"
        />
      </View>
      <Text className="min-w-0 flex-1 font-sans text-sm text-foreground-muted" numberOfLines={1}>
        {isTask ? gt("Created task · {title}", { title }) : `${gt("Created thread")} · ${title}`}
      </Text>
      <Text
        className="shrink-0 font-t3-medium text-xs text-foreground-secondary"
        style={props.clubConversation ? { color: palette.body } : undefined}
      >
        {actionLabel}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  clubCard: {
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  defaultCard: {
    borderRadius: 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(128, 128, 128, 0.25)",
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  iconSlot: {
    width: 34,
    height: 34,
    borderRadius: 9,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  actionPill: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    paddingVertical: 6,
    flexShrink: 0,
  },
});
