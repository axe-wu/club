import {
  clubDeliverableFollowUpInput,
  clubDeliverablePromptInput,
  formatClubCompactTokens,
  latestReadyCheckpointTurnCount,
  selectClubThreadDeliverables,
  type ClubDeliverableAction,
  type ClubDeliverableAttachmentItem,
  type ClubDeliverableLocalDiff,
  type ClubDeliverablePrStats,
  type ClubDeliverableRemainingIssue,
  type ClubDeliverableStatusTone,
  type ClubDeliverableTokenStats,
  type ClubDeliverablesGitStatusInput,
} from "@t3tools/client-runtime/club-deliverables";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  type EnvironmentId,
  MessageId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { formatClubDurationMs } from "@t3tools/shared/clubDisplayTime";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { useNavigation } from "@react-navigation/native";
import { GlassView } from "expo-glass-effect";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { I18nManager, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { withUniwind } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { segmentedControlColors } from "../../components/ui/segmentedControlColors";
import { Sheet } from "../../components/ui/Sheet";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useCheckpointDiff } from "../../state/queries";
import type { EnvironmentRuntimeState } from "../../state/remote-runtime-types";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { PullRequestDiffStats } from "../pull-requests/PullRequestPresentation";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import { LinkedPullRequestRow, linkedPullRequestKey } from "../threads/LinkedPullRequestList";
import { useLinkedPullRequestActions } from "../threads/useLinkedPullRequestActions";
import { ClubText as Text } from "./ClubText";
import { useClubMobilePalette } from "./clubTheme";
import { useClubUntrackedDirectoryFiles } from "./useClubUntrackedDirectoryFiles";
import { CLUB_FONT_SIZE } from "./clubType";

function randomClientId(prefix: string): string {
  const bytes = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${bytes}`;
}

export const CLUB_TASK_SEGMENT_HEIGHT = Platform.OS === "android" ? 48 : 44;
const SEGMENT_PILL_HEIGHT = 36;
const SEGMENT_TRACK_PADDING = 3;
const SEGMENT_PILL_VERTICAL_OFFSET = (CLUB_TASK_SEGMENT_HEIGHT - SEGMENT_PILL_HEIGHT) / 2;

const UniwindGlassView = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});

export function ClubTaskSegmentBar(props: {
  readonly activeTab: "conversation" | "deliverables";
  readonly topOffset: number;
  readonly onSelectTab: (tab: "conversation" | "deliverables") => void;
}) {
  const gt = useGT();
  const { colors, colorScheme, themeId } = useControlTheme();
  const reduceMotion = useReducedMotion();
  const [trackWidth, setTrackWidth] = useState(0);

  const options: ReadonlyArray<{
    readonly value: "conversation" | "deliverables";
    readonly label: string;
  }> = [
    { value: "conversation", label: gt("Conversation") },
    { value: "deliverables", label: gt("Deliverables") },
  ];
  const selectedIndex = options.findIndex((option) => option.value === props.activeTab);
  const segmentWidth = Math.max(0, trackWidth - SEGMENT_TRACK_PADDING * 2) / options.length;
  const direction = I18nManager.isRTL ? -1 : 1;

  const selectedPosition = useDerivedValue(() =>
    withTiming(selectedIndex < 0 ? 0 : selectedIndex, { duration: reduceMotion ? 0 : 180 }),
  );
  const indicatorStyle = useAnimatedStyle(() => ({
    width: segmentWidth,
    transform: [{ translateX: selectedPosition.value * segmentWidth * direction }],
  }));

  const useGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const isDark = colorScheme === "dark";
  const fallbackPalette = segmentedControlColors(
    colors,
    colorScheme,
    "standalone",
    Platform.OS,
    themeId,
  );
  const activeThumbColor = useGlass
    ? isDark
      ? "rgba(255, 255, 255, 0.2)"
      : "rgba(255, 255, 255, 0.78)"
    : fallbackPalette.selectedColor;
  const activeThumbBorderColor = useGlass
    ? isDark
      ? "rgba(255, 255, 255, 0.14)"
      : "rgba(0, 0, 0, 0.06)"
    : "transparent";
  const activeTextColor = useGlass
    ? colors["--color-foreground"]
    : fallbackPalette.selectedTextColor;
  const inactiveTextColor = useGlass
    ? isDark
      ? "rgba(255, 255, 255, 0.72)"
      : "rgba(0, 0, 0, 0.58)"
    : fallbackPalette.mutedColor;

  const indicatorBackdrop =
    selectedIndex >= 0 && segmentWidth > 0 ? (
      <Animated.View
        pointerEvents="none"
        style={[
          styles.segmentIndicator,
          {
            backgroundColor: activeThumbColor,
            borderColor: activeThumbBorderColor,
            borderWidth: useGlass ? StyleSheet.hairlineWidth : 0,
          },
          useGlass && !isDark ? styles.segmentGlassThumbShadow : null,
          indicatorStyle,
        ]}
      />
    ) : null;

  return (
    <View
      testID="club-task-segment-bar"
      pointerEvents="box-none"
      style={[styles.segmentBar, { top: props.topOffset }]}
    >
      <View
        pointerEvents="box-none"
        onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
        style={styles.segmentControlWrap}
      >
        {/* 视觉胶囊固定 36pt，点击层在下方兄弟节点占满 44pt/48dp，避免 overflow:hidden 裁切触控热区 */}
        {useGlass ? (
          <UniwindGlassView
            testID="club-task-segment-glass"
            pointerEvents="none"
            colorScheme={colorScheme}
            glassEffectStyle="regular"
            className="overflow-hidden rounded-full"
            style={styles.segmentGlassPill}
          >
            <View style={styles.segmentVisualTrack}>{indicatorBackdrop}</View>
          </UniwindGlassView>
        ) : (
          <View
            testID="club-task-segment-pill"
            pointerEvents="none"
            className="rounded-full border border-border bg-glass-fallback"
            style={[
              styles.segmentFallbackPill,
              Platform.OS === "android"
                ? styles.segmentAndroidShadow
                : styles.segmentIosFallbackShadow,
            ]}
          >
            <View style={styles.segmentVisualTrack}>{indicatorBackdrop}</View>
          </View>
        )}
        <View style={styles.segmentTabsRow}>
          {options.map((option) => {
            const selected = option.value === props.activeTab;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="tab"
                accessibilityLabel={option.label}
                accessibilityState={{ selected }}
                onPress={() => {
                  if (!selected) {
                    void Haptics.selectionAsync();
                    props.onSelectTab(option.value);
                  }
                }}
                style={({ pressed }) => [
                  styles.segmentTab,
                  pressed && !selected && { opacity: 0.7 },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentTabLabel,
                    {
                      color: selected ? activeTextColor : inactiveTextColor,
                      fontWeight: selected ? "600" : "500",
                    },
                  ]}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export interface ClubDeliverablesViewProps {
  readonly thread: OrchestrationV2ThreadShell;
  readonly threadShell?: EnvironmentThreadShell | null;
  readonly project?: EnvironmentProject | null;
  readonly runtime?: EnvironmentRuntimeState | null;
  readonly environmentId: EnvironmentId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly gitStatus: ClubDeliverablesGitStatusInput | null;
  readonly cwd: string | null;
  readonly canOperate: boolean;
  readonly topInset: number;
  readonly onOpenConversation: () => void;
  readonly onOpenFilesInspector: (() => void) | undefined;
  readonly onSelectWorkspaceFile: (path: string) => void;
}

export function ClubDeliverablesView(props: ClubDeliverablesViewProps) {
  const navigation = useNavigation();
  const palette = useClubMobilePalette();
  const gt = useGT();
  const resolveMessage = useMessages();
  const openPullRequest = useOpenPullRequest({
    context: { environmentId: props.environmentId, projectId: props.thread.projectId },
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, "send deliverables prompt");
  const createThread = useAtomCommand(threadEnvironment.create, "create task from deliverable");
  const prActions = useLinkedPullRequestActions({
    thread: props.threadShell ?? null,
    project: props.project ?? null,
    runtime: props.runtime ?? null,
  });

  const [convertedIds, setConvertedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [previewPlan, setPreviewPlan] = useState<{ title: string; markdown: string } | null>(null);

  const untrackedDirectoryFiles = useClubUntrackedDirectoryFiles(
    props.environmentId,
    props.cwd,
    props.gitStatus,
  );
  const latestCheckpointTurnCount =
    (props.thread.pullRequests?.length ?? 0) === 0
      ? latestReadyCheckpointTurnCount(props.projection?.checkpoints)
      : null;
  const fullThreadDiffQuery = useCheckpointDiff({
    environmentId: latestCheckpointTurnCount === null ? null : props.environmentId,
    threadId: latestCheckpointTurnCount === null ? null : props.thread.id,
    fromTurnCount: latestCheckpointTurnCount === null ? null : 0,
    toTurnCount: latestCheckpointTurnCount,
    ignoreWhitespace: false,
    statsOnly: true,
  });
  const fullThreadDiffStats = fullThreadDiffQuery.data?.stats ?? null;
  const view = useMemo(
    () =>
      selectClubThreadDeliverables(
        {
          thread: props.thread,
          projection: props.projection,
          gitStatus: props.gitStatus,
          fullThreadDiffStats,
          untrackedDirectoryFiles,
        },
        resolveMessage,
      ),
    [
      props.thread,
      props.projection,
      props.gitStatus,
      fullThreadDiffStats,
      untrackedDirectoryFiles,
      resolveMessage,
    ],
  );

  const prLines = useMemo(() => {
    if (view.pullRequests.length === 0) return [];
    const chains = resolveThreadPullRequestChains(view.pullRequests);
    const openChains = chains.filter((chain) =>
      chain.layers.some((link) => link.snapshot === null || link.snapshot.state === "open"),
    );
    const doneChains = chains.filter(
      (chain) =>
        !chain.layers.some((link) => link.snapshot === null || link.snapshot.state === "open"),
    );
    return [...pullRequestListLines(openChains), ...pullRequestListLines(doneChains)];
  }, [view.pullRequests]);

  const openCount = useMemo(
    () =>
      prLines.filter((line) => line.link.snapshot === null || line.link.snapshot.state === "open")
        .length,
    [prLines],
  );

  const handleLinkPullRequest = () => {
    if (prActions.canLink) {
      prActions.promptLink();
      return;
    }
    navigation.navigate("ThreadPullRequests", {
      environmentId: String(props.environmentId),
      threadId: String(props.thread.id),
    });
  };

  const runAction = async (actionId: string, action: ClubDeliverableAction) => {
    if (action.type === "go-chat") {
      props.onOpenConversation();
      return;
    }
    if (action.type === "open-pr") {
      void openPullRequest(action.pullRequest.url);
      return;
    }
    if (action.type === "open-issue") {
      void tryOpenExternalUrl(action.issue.url, "pull-request");
      return;
    }
    if (action.type === "open-diff") {
      navigation.navigate("ThreadReview", {
        environmentId: props.environmentId,
        threadId: props.thread.id,
      });
      return;
    }
    if (!props.canOperate || busyActionId !== null) return;

    if (action.type === "send-prompt") {
      setBusyActionId(actionId);
      const result = await startTurn({
        environmentId: props.environmentId,
        input: clubDeliverablePromptInput(
          props.thread,
          props.thread.id,
          MessageId.make(randomClientId("msg")),
          action.prompt,
        ),
      }).finally(() => setBusyActionId(null));
      if (result._tag === "Success") {
        props.onOpenConversation();
      }
      return;
    }

    if (action.type === "create-task") {
      setBusyActionId(actionId);
      const nextThreadId = ThreadId.make(randomClientId("thread"));
      const created = await createThread({
        environmentId: props.environmentId,
        input: clubDeliverableFollowUpInput(
          props.thread,
          nextThreadId,
          action.title || gt("Follow-up item"),
        ),
      });
      if (created._tag !== "Success") {
        setBusyActionId(null);
        return;
      }
      await startTurn({
        environmentId: props.environmentId,
        input: clubDeliverablePromptInput(
          props.thread,
          nextThreadId,
          MessageId.make(randomClientId("msg")),
          action.prompt,
        ),
      }).finally(() => setBusyActionId(null));
      setConvertedIds((prev) => new Set(prev).add(actionId));
      Dialog.alert(
        gt("Converted to a new task"),
        gt('Created task "{title}".', { title: action.title }),
      );
    }
  };

  const openAttachmentItem = (item: ClubDeliverableAttachmentItem) => {
    switch (item.kind) {
      case "issue":
        void tryOpenExternalUrl(item.issue.url, "pull-request");
        return;
      case "diff":
        navigation.navigate("ThreadReview", {
          environmentId: props.environmentId,
          threadId: props.thread.id,
        });
        return;
      case "html":
        navigation.navigate("ThreadAttachment", {
          environmentId: String(props.environmentId),
          threadId: String(props.thread.id),
          attachmentId: item.htmlRender.attachmentId,
          name: htmlRenderFileName(item.htmlRender.title),
          mimeType: "text/html",
          sizeBytes: "0",
          htmlRender: "1",
        });
        return;
      case "plan":
        setPreviewPlan({ title: item.title, markdown: item.markdown });
        return;
      case "attachment":
        navigation.navigate("ThreadAttachment", {
          environmentId: String(props.environmentId),
          threadId: String(props.thread.id),
          attachmentId: item.attachment.id,
          name: item.attachment.name,
          mimeType: item.attachment.mimeType,
          sizeBytes: String(item.attachment.sizeBytes),
        });
        return;
      case "workspace-file":
        props.onSelectWorkspaceFile(item.relativePath);
        return;
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: palette.canvas }]}>
      <ClubDeliverablesOverview
        prStats={view.prStats}
        localDiff={view.localDiff}
        tokenStats={view.tokenStats}
        pullRequestCount={prLines.length}
        pullRequestsSection={
          prLines.length > 0 ? (
            <View
              testID="club-deliverables-prs"
              style={[
                styles.cardBox,
                { borderColor: palette.hair, backgroundColor: palette.surface },
              ]}
            >
              {prLines.map((line, index) => (
                <LinkedPullRequestRow
                  key={linkedPullRequestKey(line)}
                  line={line}
                  separator={index < prLines.length - 1}
                  surfaceClassName="text-screen"
                  openPullRequest={openPullRequest}
                  actions={props.threadShell ? prActions : null}
                />
              ))}
              <View style={[styles.prFooter, { borderTopColor: palette.hair }]}>
                <Text style={[styles.prFooterMeta, { color: palette.muted }]}>
                  {gt("{open} open · {linked} linked", { open: openCount, linked: prLines.length })}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleLinkPullRequest}
                  style={({ pressed }) => [styles.prFooterBtn, pressed && { opacity: 0.65 }]}
                >
                  <Text style={[styles.prFooterBtnText, { color: palette.ink }]}>
                    + {gt("Link pull request")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null
        }
        attachments={view.attachments}
        remainingIssues={view.remainingIssues}
        empty={view.empty}
        emptyMessage={view.emptyMessage}
        topInset={props.topInset}
        busyActionId={busyActionId}
        convertedIds={convertedIds}
        isActionDisabled={(action) =>
          !props.canOperate && (action.type === "send-prompt" || action.type === "create-task")
        }
        onAction={(id, action) => void runAction(id, action)}
        onOpenAttachment={openAttachmentItem}
        footer={
          <>
            {props.onOpenFilesInspector ? (
              <Pressable
                accessibilityRole="button"
                onPress={props.onOpenFilesInspector}
                style={({ pressed }) => [styles.footerRow, pressed && { opacity: 0.65 }]}
              >
                <Text style={[styles.footerText, { color: palette.muted }]}>
                  {gt("All workspace files")}
                </Text>
                <Text style={[styles.footerText, { color: palette.muted }]}>›</Text>
              </Pressable>
            ) : null}
            {prLines.length === 0 && (props.gitStatus?.isRepo === true || prActions.canLink) ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleLinkPullRequest}
                style={({ pressed }) => [styles.footerRow, pressed && { opacity: 0.65 }]}
              >
                <Text style={[styles.footerText, { color: palette.muted }]}>
                  + {gt("Link pull request")}
                </Text>
                <Text style={[styles.footerText, { color: palette.muted }]}>›</Text>
              </Pressable>
            ) : null}
          </>
        }
      />

      <ClubPlanPreviewModal title={previewPlan?.title ?? null} onClose={() => setPreviewPlan(null)}>
        {previewPlan ? (
          <FileMarkdownPreview
            cwd={props.cwd ?? ""}
            relativePath=""
            environmentId={props.environmentId}
            threadId={props.thread.id}
            markdown={previewPlan.markdown}
            captured
          />
        ) : null}
      </ClubPlanPreviewModal>
    </View>
  );
}

interface DeliverablesAttachmentRow {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly subtitle: string;
  readonly rightText: string;
  readonly rightTone: ClubDeliverableStatusTone;
}

function ClubDeliverablesStatsBar(props: {
  readonly prStats: ClubDeliverablePrStats | null;
  readonly localDiff: ClubDeliverableLocalDiff | null;
  readonly tokenStats: ClubDeliverableTokenStats | null;
  readonly attachmentCount: number;
}) {
  const palette = useClubMobilePalette();
  const gt = useGT();
  const messages = useMessages();
  const [tokenExpanded, setTokenExpanded] = useState(false);

  const openStatus = pullRequestStatus({ state: "open", isDraft: false }, messages);
  const mergedStatus = pullRequestStatus({ state: "merged", isDraft: false }, messages);
  const draftStatus = pullRequestStatus({ state: "open", isDraft: true }, messages);
  const closedStatus = pullRequestStatus({ state: "closed", isDraft: false }, messages);

  const { prStats, localDiff, tokenStats, attachmentCount } = props;
  if (prStats === null && localDiff === null && tokenStats === null && attachmentCount === 0) {
    return null;
  }

  const durationText =
    tokenStats?.durationMs != null && tokenStats.durationMs > 0
      ? formatClubDurationMs(tokenStats.durationMs)
      : null;

  return (
    <View testID="club-deliverables-stats" style={styles.statsWrap}>
      <View style={styles.statsGrid}>
        {prStats !== null ? (
          <>
            <View
              style={[
                styles.statCard,
                { borderColor: palette.hair, backgroundColor: palette.surface },
              ]}
            >
              <View style={styles.statHeader}>
                <Text style={[styles.statLabel, { color: palette.muted }]}>
                  {gt("Pull requests")}
                </Text>
                <Text style={[styles.statLabel, { color: palette.muted }]}>{prStats.total}</Text>
              </View>
              <View style={styles.statValuesRow}>
                {prStats.open > 0 ? (
                  <View style={styles.statIconPair}>
                    <SymbolView
                      name={openStatus.icon}
                      size={13}
                      tintColorClassName={openStatus.tint}
                    />
                    <Text style={[styles.statValue, { color: palette.ink }]}>
                      {gt("{count} Open", { count: String(prStats.open) })}
                    </Text>
                  </View>
                ) : null}
                {prStats.merged > 0 ? (
                  <View style={styles.statIconPair}>
                    <SymbolView
                      name={mergedStatus.icon}
                      size={13}
                      tintColorClassName={mergedStatus.tint}
                    />
                    <Text style={[styles.statValue, { color: palette.ink }]}>
                      {gt("{count} Merged", { count: String(prStats.merged) })}
                    </Text>
                  </View>
                ) : null}
                {prStats.draft > 0 ? (
                  <View style={styles.statIconPair}>
                    <SymbolView
                      name={draftStatus.icon}
                      size={13}
                      tintColorClassName={draftStatus.tint}
                    />
                    <Text style={[styles.statValue, { color: palette.muted }]}>
                      {gt("{count} Draft", { count: String(prStats.draft) })}
                    </Text>
                  </View>
                ) : null}
                {prStats.closed > 0 ? (
                  <View style={styles.statIconPair}>
                    <SymbolView
                      name={closedStatus.icon}
                      size={13}
                      tintColorClassName={closedStatus.tint}
                    />
                    <Text style={[styles.statValue, { color: palette.muted }]}>
                      {gt("{count} Closed", { count: String(prStats.closed) })}
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>
            {prStats.hasDiffStats ? (
              <View
                style={[
                  styles.statCard,
                  { borderColor: palette.hair, backgroundColor: palette.surface },
                ]}
              >
                <View style={styles.statHeader}>
                  <Text style={[styles.statLabel, { color: palette.muted }]}>
                    {gt("Code changes")}
                  </Text>
                  <Text style={[styles.statLabel, { color: palette.muted }]}>
                    {gt("{count, plural, one {{count} file} other {{count} files}}", {
                      count: String(prStats.changedFiles),
                    })}
                  </Text>
                </View>
                <PullRequestDiffStats additions={prStats.additions} deletions={prStats.deletions} />
              </View>
            ) : null}
          </>
        ) : localDiff !== null ? (
          <View
            style={[
              styles.statCard,
              { borderColor: palette.hair, backgroundColor: palette.surface },
            ]}
          >
            <View style={styles.statHeader}>
              <Text style={[styles.statLabel, { color: palette.muted }]}>
                {gt("Workspace changes")}
              </Text>
              <Text style={[styles.statLabel, { color: palette.muted }]}>
                {gt("{count, plural, one {{count} file} other {{count} files}}", {
                  count: String(localDiff.fileCount),
                })}
              </Text>
            </View>
            {localDiff.additions > 0 || localDiff.deletions > 0 ? (
              <PullRequestDiffStats
                additions={localDiff.additions}
                deletions={localDiff.deletions}
              />
            ) : (
              <Text style={[styles.statSub, { color: palette.muted }]}>{gt("Has changes")}</Text>
            )}
          </View>
        ) : attachmentCount > 0 ? (
          <View
            style={[
              styles.statCard,
              { borderColor: palette.hair, backgroundColor: palette.surface },
            ]}
          >
            <Text style={[styles.statLabel, { color: palette.muted }]}>{gt("Attachments")}</Text>
            <Text style={[styles.statValue, { color: palette.ink }]}>
              {gt("{count, plural, one {{count} item} other {{count} items}}", {
                count: String(attachmentCount),
              })}
            </Text>
          </View>
        ) : null}

        {tokenStats !== null ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setTokenExpanded((prev) => !prev)}
            style={({ pressed }) => [
              styles.statCard,
              { borderColor: palette.hair, backgroundColor: palette.surface },
              pressed && { opacity: 0.75 },
            ]}
          >
            <View style={styles.statHeader}>
              <Text style={[styles.statLabel, { color: palette.muted }]}>{gt("Tokens")}</Text>
              <Text style={[styles.statLabel, { color: palette.muted }]}>
                {tokenExpanded ? "▴" : "▾"}
              </Text>
            </View>
            <Text style={[styles.statValue, { color: palette.ink }]}>
              {formatClubCompactTokens(tokenStats.totalTokens)}
            </Text>
            {tokenStats.turns > 0 || durationText ? (
              <Text style={[styles.statSub, { color: palette.muted }]}>
                {[
                  tokenStats.turns > 0
                    ? gt("{count, plural, one {{count} turn} other {{count} turns}}", {
                        count: String(tokenStats.turns),
                      })
                    : null,
                  durationText,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>

      {tokenStats !== null && tokenExpanded ? (
        <View
          testID="club-deliverables-token-detail"
          style={[
            styles.tokenDetail,
            { borderColor: palette.hair, backgroundColor: palette.surface },
          ]}
        >
          <Text style={[styles.tokenDetailText, { color: palette.muted }]}>
            {gt("Input {count}", { count: formatClubCompactTokens(tokenStats.inputTokens) })}
          </Text>
          {tokenStats.cachedInputTokens > 0 ? (
            <Text style={[styles.tokenDetailText, { color: palette.muted }]}>
              {gt("Cached {count}", {
                count: formatClubCompactTokens(tokenStats.cachedInputTokens),
              })}
            </Text>
          ) : null}
          <Text style={[styles.tokenDetailText, { color: palette.muted }]}>
            {gt("Output {count}", { count: formatClubCompactTokens(tokenStats.outputTokens) })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 交付物总览：统计条 + 原生 PR 列表 + 附件列表（点击预览）+ 缺失项；私聊任务与 Hub 群任务共用。 */
export function ClubDeliverablesOverview<Action, Item extends DeliverablesAttachmentRow>({
  prStats,
  localDiff = null,
  tokenStats = null,
  pullRequestsSection,
  pullRequestCount,
  attachments,
  remainingIssues,
  empty,
  emptyMessage,
  topInset,
  busyActionId = null,
  convertedIds,
  isActionDisabled = () => false,
  onAction,
  onOpenAttachment,
  footer,
}: {
  readonly prStats: ClubDeliverablePrStats | null;
  readonly localDiff?: ClubDeliverableLocalDiff | null;
  readonly tokenStats?: ClubDeliverableTokenStats | null;
  readonly pullRequestsSection?: ReactNode;
  readonly pullRequestCount: number;
  readonly attachments: ReadonlyArray<Item>;
  readonly remainingIssues: ReadonlyArray<
    Omit<ClubDeliverableRemainingIssue, "action"> & { readonly action: Action }
  >;
  readonly empty: boolean;
  readonly emptyMessage: string;
  readonly topInset: number;
  readonly busyActionId?: string | null;
  readonly convertedIds?: ReadonlySet<string>;
  readonly isActionDisabled?: (action: Action) => boolean;
  readonly onAction: (id: string, action: Action) => void;
  readonly onOpenAttachment: (item: Item) => void;
  readonly footer?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const palette = useClubMobilePalette();
  const gt = useGT();

  const toneColor = (tone: ClubDeliverableStatusTone) => {
    switch (tone) {
      case "ok":
        return palette.statusDone;
      case "fail":
        return palette.statusFailed;
      case "warn":
        return palette.statusWaiting;
      default:
        return palette.muted;
    }
  };

  const issueDotColor = (severity: ClubDeliverableRemainingIssue["severity"]) => {
    switch (severity) {
      case "fail":
        return palette.statusFailed;
      case "warn":
        return palette.statusWaiting;
      default:
        return palette.muted;
    }
  };

  return (
    <ScrollView
      testID="club-deliverables-scroll"
      style={styles.scroll}
      contentContainerStyle={{
        paddingTop: topInset + 14,
        paddingBottom: Math.max(insets.bottom, 16) + 24,
        paddingHorizontal: 16,
        gap: 16,
      }}
      showsVerticalScrollIndicator={false}
    >
      {/* 1. 顶部统计条 */}
      <ClubDeliverablesStatsBar
        prStats={prStats}
        localDiff={localDiff}
        tokenStats={tokenStats}
        attachmentCount={attachments.length}
      />

      {empty ? (
        <Text testID="club-deliverables-empty" style={[styles.emptyText, { color: palette.muted }]}>
          {emptyMessage}
        </Text>
      ) : null}

      {/* 2. 原生 PR 列表 */}
      {pullRequestsSection ? (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              {gt("Pull requests")}
            </Text>
            <Text style={[styles.sectionCount, { color: palette.muted }]}>{pullRequestCount}</Text>
          </View>
          {pullRequestsSection}
        </View>
      ) : null}

      {/* 3. 附件与产出物列表（点击预览） */}
      {attachments.length > 0 ? (
        <View testID="club-deliverables-attachments" style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              {gt("Attachments & outputs")}
            </Text>
            <Text style={[styles.sectionCount, { color: palette.muted }]}>
              {attachments.length}
            </Text>
          </View>
          <View
            style={[
              styles.cardBox,
              { borderColor: palette.hair, backgroundColor: palette.surface },
            ]}
          >
            {attachments.map((item, idx) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                onPress={() => onOpenAttachment(item)}
                style={({ pressed }) => [
                  styles.itemRow,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.hair,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <View style={[styles.kindTag, { borderColor: palette.hair }]}>
                  <Text style={[styles.kindTagText, { color: palette.muted }]}>{item.tag}</Text>
                </View>
                <View style={styles.rowText}>
                  <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                    {item.title}
                  </Text>
                  <Text numberOfLines={1} style={[styles.rowSub, { color: palette.muted }]}>
                    {item.subtitle}
                  </Text>
                </View>
                <Text style={[styles.rowRight, { color: toneColor(item.rightTone) }]}>
                  {item.rightText}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {/* 4. 缺失项 / 待处理 */}
      {remainingIssues.length > 0 ? (
        <View testID="club-deliverables-issues" style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              {gt("Missing & remaining items")}
            </Text>
            <Text style={[styles.sectionCount, { color: palette.muted }]}>
              {remainingIssues.filter((item) => !convertedIds?.has(item.id)).length}
            </Text>
          </View>
          <View
            style={[
              styles.cardBox,
              { borderColor: palette.hair, backgroundColor: palette.surface },
            ]}
          >
            {remainingIssues.map((issue, idx) => {
              const converted = convertedIds?.has(issue.id) ?? false;
              const busy = busyActionId === issue.id;
              const disabled = converted || busy || isActionDisabled(issue.action);
              return (
                <View
                  key={issue.id}
                  style={[
                    styles.issueRow,
                    idx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.hair,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.issueDot,
                      { backgroundColor: converted ? palette.hair : issueDotColor(issue.severity) },
                    ]}
                  />
                  <View style={styles.rowText}>
                    <Text
                      style={[
                        styles.rowTitle,
                        { color: converted ? palette.muted : palette.ink },
                        converted && styles.strikeText,
                      ]}
                    >
                      {issue.title}
                    </Text>
                    <Text style={[styles.rowSub, { color: palette.muted }]}>{issue.source}</Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={() => onAction(issue.id, issue.action)}
                    style={({ pressed }) => [
                      styles.inlineBtn,
                      {
                        borderColor: converted ? "transparent" : palette.hair,
                        opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.inlineBtnText,
                        { color: converted ? palette.muted : palette.ink },
                      ]}
                    >
                      {converted
                        ? gt("Converted to task")
                        : busy
                          ? gt("Processing…")
                          : issue.actionLabel}
                    </Text>
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* 5. 底部次级入口 */}
      {footer ? (
        <View style={[styles.footerSection, { borderTopColor: palette.hair }]}>{footer}</View>
      ) : null}
    </ScrollView>
  );
}

/** 方案文档预览弹层；正文由调用方渲染（私聊走工作区 Markdown 预览，Hub 走消息 Markdown）。 */
export function ClubPlanPreviewModal(props: {
  readonly title: string | null;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  if (props.title === null) return null;
  return (
    <Sheet
      title={props.title || gt("Task plan")}
      headerMode="inline"
      initialDetent={0.88}
      onClose={props.onClose}
    >
      {props.children}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  statsWrap: { gap: 8 },
  statsGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  statCard: {
    flexGrow: 1,
    minWidth: 136,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  statHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  statLabel: { fontSize: CLUB_FONT_SIZE.micro, fontWeight: "500" },
  statValuesRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  statIconPair: { flexDirection: "row", alignItems: "center", gap: 4 },
  statValue: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  statSub: { fontSize: CLUB_FONT_SIZE.micro },
  tokenDetail: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  tokenDetailText: { fontSize: CLUB_FONT_SIZE.micro },
  emptyText: { textAlign: "center", paddingVertical: 20, fontSize: CLUB_FONT_SIZE.label },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sectionTitle: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  sectionCount: { fontSize: CLUB_FONT_SIZE.caption },
  cardBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
  },
  prFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  prFooterMeta: { fontSize: CLUB_FONT_SIZE.micro },
  prFooterBtn: { paddingHorizontal: 4, paddingVertical: 2 },
  prFooterBtnText: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  issueRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  issueDot: { width: 6, height: 6, borderRadius: 3, marginTop: 7 },
  itemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  kindTag: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
    minWidth: 42,
    alignItems: "center",
  },
  kindTagText: { fontSize: CLUB_FONT_SIZE.micro, fontWeight: "600" },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  rowTitle: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "500", lineHeight: 19 },
  strikeText: { textDecorationLine: "line-through" },
  rowSub: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  rowRight: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "500" },
  inlineBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    marginTop: 1,
  },
  inlineBtnText: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "500" },
  footerSection: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 6 },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 10,
  },
  footerText: { fontSize: CLUB_FONT_SIZE.footnote },
  segmentBar: {
    position: "absolute",
    left: 0,
    right: 0,
    height: CLUB_TASK_SEGMENT_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    zIndex: 12,
    elevation: 12,
  },
  segmentControlWrap: {
    width: "100%",
    maxWidth: 232,
    height: CLUB_TASK_SEGMENT_HEIGHT,
    justifyContent: "center",
  },
  segmentGlassPill: {
    position: "absolute",
    left: 0,
    right: 0,
    top: SEGMENT_PILL_VERTICAL_OFFSET,
    height: SEGMENT_PILL_HEIGHT,
    borderRadius: 999,
    borderCurve: "continuous",
  },
  segmentFallbackPill: {
    position: "absolute",
    left: 0,
    right: 0,
    top: SEGMENT_PILL_VERTICAL_OFFSET,
    height: SEGMENT_PILL_HEIGHT,
    borderRadius: 999,
  },
  segmentAndroidShadow: {
    elevation: 4,
    shadowColor: "#000000",
  },
  segmentIosFallbackShadow: {
    shadowColor: "#000000",
    shadowOpacity: 0.1,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
  },
  segmentVisualTrack: {
    flex: 1,
    borderRadius: 999,
    overflow: "hidden",
  },
  segmentTabsRow: {
    flexDirection: "row",
    alignItems: "center",
    height: CLUB_TASK_SEGMENT_HEIGHT,
    paddingHorizontal: SEGMENT_TRACK_PADDING,
    zIndex: 1,
    elevation: 5,
  },
  segmentIndicator: {
    position: "absolute",
    top: SEGMENT_TRACK_PADDING,
    bottom: SEGMENT_TRACK_PADDING,
    start: SEGMENT_TRACK_PADDING,
    borderRadius: 999,
    borderCurve: "continuous",
  },
  segmentGlassThumbShadow: {
    shadowColor: "#000000",
    shadowOpacity: 0.08,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  segmentTab: {
    flex: 1,
    height: CLUB_TASK_SEGMENT_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  segmentTabLabel: {
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
  },
});
