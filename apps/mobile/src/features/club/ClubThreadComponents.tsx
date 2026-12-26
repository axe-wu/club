import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeHasInterruptibleRun } from "@t3tools/client-runtime/state/thread-execution";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  ThreadId,
  type ClubAgent,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  canViewTaskAgentFullSession,
  resolveTaskAgentPresentation,
  type ClubTaskAgentPresentation,
} from "@t3tools/client-runtime/club-task-presentation";
import { sanitizeClubWorkLabel } from "@t3tools/shared/clubActivityLabel";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import type { MediaMenuExtraAction } from "../../components/MediaActionsMenu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { buildClubMessageMenuActions, parseClubMessageMenuEvent } from "./clubMessageMenu";
import { CLUB_PROCESS_ROW_GAP, THREAD_WORK_ROW_MIN_HEIGHT } from "../../lib/layout";
import * as Dialog from "../../components/ui/Dialog";
import {
  deriveClubLiveAgentActivity,
  type ClubLiveAgentActivityStep,
  type ThreadFeedLatestRun,
} from "../../lib/threadActivity";
import { tryOpenSafeMarkdownUrl } from "../../lib/openExternalUrl";
import { uuidv4 } from "../../lib/uuid";
import { useClubPrivateNote } from "../../state/queries";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useV2ItemSupport } from "../../state/v2-item-support";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell } from "../threads/threadForkNavigation";
import { ClubStandaloneMarkdownContent } from "../threads/AssistantMarkdown";
import { useRetryCountdownSuffix } from "../threads/use-visible-second-clock";
import { ClubAvatar } from "./ClubAvatarView";
import type { ClubMobilePalette } from "./clubTheme";

export interface ClubDeliveryItem {
  readonly agentId: string;
  readonly messageId: string;
  readonly threadId?: ThreadId | undefined;
}

const openClubMarkdownUrl = (href: string) => {
  void tryOpenSafeMarkdownUrl(href);
};

export interface ClubAuthorIdentity {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl?: string | undefined;
}

function resolveClubAgent(
  clubAgents: Readonly<Record<string, ClubAgent>> | undefined,
  agentId: string | undefined,
): ClubAgent | undefined {
  if (!agentId || !clubAgents || !Object.hasOwn(clubAgents, agentId)) return undefined;
  return clubAgents[agentId];
}

export function resolveClubInlineDeliveries(input: {
  readonly deliveries: ReadonlyArray<ClubDeliveryItem> | undefined;
  readonly primaryAgentId?: string | undefined;
  readonly senderAgentId?: string | undefined;
}): ReadonlyArray<ClubDeliveryItem> {
  const deliveries = input.deliveries;
  if (!deliveries || deliveries.length === 0) return [];
  const hasExternalTarget =
    input.senderAgentId !== undefined
      ? deliveries.some((delivery) => delivery.agentId !== input.senderAgentId)
      : deliveries.some((delivery) => delivery.agentId !== input.primaryAgentId);
  if (!hasExternalTarget) return [];
  return input.senderAgentId === undefined
    ? deliveries
    : deliveries.filter((delivery) => delivery.agentId !== input.senderAgentId);
}

/**
 * 投递目标都是协作者：只显示送达与运行状态，不进入其过程线程（主责 Agent 之外不展示过程）。
 */
function ClubDeliveryChipContent(props: {
  readonly delivery: ClubDeliveryItem;
  readonly senderName?: string | undefined;
  readonly status?: string | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
}) {
  const gt = useGT();
  const targetName =
    resolveClubAgent(props.clubAgents, props.delivery.agentId)?.name ?? gt("Collaborating Agent");
  const trimmedSender = props.senderName?.trim();
  const directionLabel = trimmedSender ? `${trimmedSender} → ${targetName}` : `→ ${targetName}`;
  const { status } = props;
  const isWorking =
    status === "preparing" || status === "starting" || status === "running" || status === "waiting";
  const isWaiting = status === "waiting";
  const isQueued = status === "queued";
  const isFailed = status === "failed";
  const isStopped = status === "interrupted" || status === "cancelled";
  const chipLabel = isWaiting
    ? gt("{direction} · Waiting to be handled", { direction: directionLabel })
    : isQueued
      ? gt("{direction} · Pending", { direction: directionLabel })
      : isFailed
        ? gt("{direction} · Failed", { direction: directionLabel })
        : isStopped
          ? gt("{direction} · Stopped", { direction: directionLabel })
          : directionLabel;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
      }}
    >
      <Text
        allowFontScaling={false}
        numberOfLines={1}
        style={{
          fontFamily: "System",
          fontSize: CLUB_FONT_SIZE.caption,
          lineHeight: 16,
          fontWeight: isWorking || isFailed ? "500" : "400",
          color: isFailed
            ? props.palette.statusFailed
            : isWorking
              ? props.palette.statusRunning
              : props.palette.muted,
        }}
      >
        {chipLabel}
      </Text>
    </View>
  );
}

function ClubDeliveryChipWithRunStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly delivery: ClubDeliveryItem;
  readonly senderName?: string | undefined;
  readonly targetThreadId: ThreadId;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
}) {
  const quietThread = useAtomValue(
    environmentThreadDetails.quietThreadAtom(
      scopeThreadRef(props.environmentId, props.targetThreadId),
    ),
  );
  const run = quietThread?.projection.runs.find(
    (candidate) => candidate.userMessageId === props.delivery.messageId,
  );
  return (
    <ClubDeliveryChipContent
      delivery={props.delivery}
      senderName={props.senderName}
      status={run?.status}
      clubAgents={props.clubAgents}
      palette={props.palette}
    />
  );
}

export function ClubDeliveryChip(props: {
  readonly environmentId: EnvironmentId;
  readonly delivery: ClubDeliveryItem;
  readonly senderName?: string | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
}) {
  if (props.delivery.threadId === undefined) {
    return (
      <ClubDeliveryChipContent
        delivery={props.delivery}
        senderName={props.senderName}
        clubAgents={props.clubAgents}
        palette={props.palette}
      />
    );
  }
  return (
    <ClubDeliveryChipWithRunStatus
      environmentId={props.environmentId}
      delivery={props.delivery}
      senderName={props.senderName}
      targetThreadId={props.delivery.threadId}
      clubAgents={props.clubAgents}
      palette={props.palette}
    />
  );
}

const EMPTY_VISIBLE_TURN_ITEMS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [];
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("club-live-visible-turn-items:empty"),
);

/** 筛选当前任务下处于执行中或排队中的协作者会话，按加入时间稳定排序，用于底部统一实时过程条。 */
export function selectActiveClubParticipantShells(
  shells: ReadonlyArray<EnvironmentThreadShell> | undefined,
  environmentId: EnvironmentId,
  taskThreadId: ThreadId,
): ReadonlyArray<EnvironmentThreadShell> {
  if (!shells) return [];
  return shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        shell.club?.kind === "participant" &&
        shell.club.sourceThreadId === taskThreadId &&
        shell.deletedAt === null &&
        shell.archivedAt === null &&
        (threadRuntimeIsActive(shell.runtime) || shell.latestRun?.status === "queued"),
    )
    .sort(
      (left, right) =>
        (left.createdAt ?? "").localeCompare(right.createdAt ?? "") ||
        (left.club?.kind === "participant" ? left.club.agentId : "").localeCompare(
          right.club?.kind === "participant" ? right.club.agentId : "",
        ),
    );
}

export function isClubPrimaryThreadLive(input: {
  readonly shell?: EnvironmentThreadShell | null | undefined;
  readonly latestRun?: ThreadFeedLatestRun | null | undefined;
  readonly activeWorkStartedAt?: string | null | undefined;
}): { readonly isWorking: boolean; readonly isQueued: boolean } {
  const runStatus = input.latestRun?.status;
  const runIsWorking =
    runStatus === "preparing" ||
    runStatus === "starting" ||
    runStatus === "running" ||
    runStatus === "waiting";
  const isWorking =
    threadRuntimeIsActive(input.shell?.runtime) ||
    runIsWorking ||
    input.activeWorkStartedAt != null;
  const isQueued =
    !isWorking && (input.shell?.latestRun?.status === "queued" || runStatus === "queued");
  return { isWorking, isQueued };
}

function ClubLiveExpandedSteps(props: {
  readonly environmentId: EnvironmentId;
  readonly steps: ReadonlyArray<ClubLiveAgentActivityStep>;
  readonly palette: ClubMobilePalette;
}) {
  const activeRetryStep = props.steps.findLast((step) => step.activeRetry !== undefined);
  const retrySuffix = useRetryCountdownSuffix(
    props.environmentId,
    activeRetryStep?.activeRetry ?? null,
  );
  return (
    <View
      style={{
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: props.palette.hair,
        backgroundColor: props.palette.surface,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      {props.steps.length === 0 ? (
        <Text
          allowFontScaling={false}
          style={{
            fontFamily: "System",
            fontSize: CLUB_FONT_SIZE.caption,
            lineHeight: 17,
            color: props.palette.muted,
          }}
        >
          <T>Thinking, waiting for work steps…</T>
        </Text>
      ) : (
        <ScrollView
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          style={{ maxHeight: 180 }}
          contentContainerStyle={{ gap: 5 }}
        >
          {props.steps.map((step) => (
            <View
              key={step.id}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minWidth: 0,
              }}
            >
              {step.status === "running" ? (
                <View
                  style={{
                    width: 5.5,
                    height: 5.5,
                    borderRadius: 2.75,
                    backgroundColor: props.palette.statusRunning,
                    flexShrink: 0,
                  }}
                />
              ) : (
                <SymbolView
                  name={step.status === "failed" ? "exclamationmark.circle" : "checkmark"}
                  size={11}
                  tintColor={
                    step.status === "failed" ? props.palette.statusFailed : props.palette.statusDone
                  }
                  type="monochrome"
                />
              )}
              <Text
                allowFontScaling={false}
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontFamily: "System",
                  fontSize: CLUB_FONT_SIZE.caption,
                  lineHeight: 16,
                  fontWeight: step.status === "running" ? "500" : "400",
                  color:
                    step.status === "failed"
                      ? props.palette.statusFailed
                      : step.status === "running"
                        ? props.palette.body
                        : props.palette.muted,
                }}
              >
                {step.id === activeRetryStep?.id ? `${step.label}${retrySuffix}` : step.label}
              </Text>
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function localTaskAgentPresentation(
  primaryAgentId: string | undefined,
  agentId: string,
): ClubTaskAgentPresentation {
  return resolveTaskAgentPresentation({
    primaryAgentId,
    agentId,
    agentOwnerUserId: LOCAL_TASK_VIEWER,
    viewerUserId: LOCAL_TASK_VIEWER,
  });
}
function localTaskAgentCanViewSession() {
  return canViewTaskAgentFullSession({
    agentOwnerUserId: LOCAL_TASK_VIEWER,
    viewerUserId: LOCAL_TASK_VIEWER,
  });
}
// 本机任务线程里的 Agent 都属于当前查看者，本人均允许查看完整执行过程。
const LOCAL_TASK_VIEWER = "local-viewer";

/** 方案 B 统一极简单行实时过程条：自有 Agent（主责或协作者）展开实时步骤，非自有只报运行状态。 */
function ClubLiveAgentProcessRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agentId: string;
  readonly fallbackName?: string | undefined;
  readonly presentation: ClubTaskAgentPresentation;
  readonly canViewFullSession?: boolean | undefined;
  readonly shell?: EnvironmentThreadShell | null | undefined;
  readonly latestRun?: ThreadFeedLatestRun | null | undefined;
  readonly activeWorkStartedAt?: string | null | undefined;
  readonly showStopButton: boolean;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly onPressPendingRequest?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const showsProcess = props.canViewFullSession ?? props.presentation === "primary-full";
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const quietThread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));

  const runtimeWorking =
    threadRuntimeIsActive(props.shell?.runtime) || props.activeWorkStartedAt != null;
  const fallbackRunId =
    props.shell?.runtime?.activeRunId ??
    props.shell?.latestRun?.runId ??
    props.latestRun?.runId ??
    null;
  const fallbackRunStatus = props.shell?.latestRun?.status ?? props.latestRun?.status;

  const quietActivity = deriveClubLiveAgentActivity({
    visibleTurnItems: quietThread?.projection.visibleTurnItems,
    runs: quietThread?.projection.runs,
    fallbackRunId,
    fallbackRunStatus,
    isRuntimeWorking: runtimeWorking,
  });

  // 仅当存在被 quietThreadAtom 剥离文本的思考项或主责展开明细时按需订阅完整 turnItems，避免流式正文高频重渲染。
  const needsLiveItems = showsProcess && (quietActivity.needsLiveItems || expanded);
  const liveVisibleItems = useAtomValue(
    needsLiveItems
      ? environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef)
      : EMPTY_VISIBLE_TURN_ITEMS_ATOM,
  );
  const activity =
    needsLiveItems && liveVisibleItems && liveVisibleItems.length > 0
      ? deriveClubLiveAgentActivity({
          visibleTurnItems: liveVisibleItems,
          runs: quietThread?.projection.runs,
          fallbackRunId,
          fallbackRunStatus,
          isRuntimeWorking: runtimeWorking,
        })
      : quietActivity;

  const agent = resolveClubAgent(props.clubAgents, props.agentId);
  const name =
    agent?.name ?? props.fallbackName ?? (showsProcess ? "Agent" : gt("Collaborating Agent"));
  const isWorking = activity.isWorking;
  const isQueued = activity.isQueued;
  const hasFailure = activity.hasFailure;
  const hasPendingRequest =
    props.shell?.hasPendingApprovals === true || props.shell?.hasPendingUserInput === true;
  const statusLabel = isQueued ? gt("Queued") : gt("Running…");
  const retrySuffix = useRetryCountdownSuffix(
    props.environmentId,
    showsProcess ? (activity.activeRetry ?? null) : null,
  );
  const displayLabel = showsProcess
    ? `${sanitizeClubWorkLabel(activity.label) || statusLabel}${retrySuffix}`
    : statusLabel;
  const canStop =
    props.showStopButton &&
    (threadRuntimeHasInterruptibleRun(props.shell?.runtime) || (showsProcess && isWorking));
  const isRowInteractive =
    showsProcess || (hasPendingRequest && props.onPressPendingRequest !== undefined);

  const bg = hasFailure
    ? props.palette.surfaceOverlay
    : isWorking
      ? props.palette.statusRunningBg
      : props.palette.surfaceOverlay;
  const textColor = hasFailure
    ? props.palette.statusFailed
    : isWorking
      ? props.palette.body
      : props.palette.muted;

  const handlePrimaryPress = () => {
    void Haptics.selectionAsync();
    if (hasPendingRequest && props.onPressPendingRequest) {
      props.onPressPendingRequest(props.threadId);
    }
    if (showsProcess) {
      setExpanded((value) => !value);
    }
  };

  const handleStop = () => {
    if (stopping || !canStop) return;
    setStopping(true);
    void Haptics.selectionAsync();
    void interruptTurn({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    })
      .then((result) => {
        if (isAtomCommandInterrupted(result)) return;
        if (result._tag === "Failure") {
          Dialog.alert(gt("Can't stop the Agent right now"), gt("Reconnect and try again."));
        }
      })
      .finally(() => {
        setStopping(false);
      });
  };

  const primaryAccessibilityLabel = expanded
    ? gt("Collapse {name}'s run details", { name })
    : gt("Expand {name}'s run details: {label}", { name, label: displayLabel });

  return (
    <View
      style={{
        width: "100%",
        backgroundColor: bg,
        borderColor: hasFailure ? props.palette.statusFailed : "transparent",
        borderWidth: hasFailure ? StyleSheet.hairlineWidth : 0,
        borderRadius: 10,
        borderCurve: "continuous",
        overflow: "hidden",
      }}
    >
      <View
        style={{
          width: "100%",
          minHeight: 36,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <Pressable
          accessibilityRole={isRowInteractive ? "button" : undefined}
          accessibilityLabel={
            hasPendingRequest && props.onPressPendingRequest
              ? gt("Handle {name}'s pending approval or confirmation: {label}", {
                  name,
                  label: displayLabel,
                })
              : showsProcess
                ? primaryAccessibilityLabel
                : gt("{name}: {label}", { name, label: displayLabel })
          }
          accessibilityState={showsProcess ? { expanded } : undefined}
          disabled={!isRowInteractive}
          onPress={handlePrimaryPress}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingLeft: 9,
            paddingRight: canStop ? 6 : 9,
            paddingVertical: 7,
            opacity: pressed ? 0.68 : 1,
          })}
        >
          <ClubAvatar
            environmentId={props.environmentId}
            avatarId={props.agentId}
            avatarUrl={agent?.avatarUrl}
            name={name}
            size={18}
            fontSize={9}
          />
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              fontFamily: "System",
              fontSize: CLUB_FONT_SIZE.label,
              lineHeight: 17,
              fontWeight: "600",
              color: props.palette.ink,
              flexShrink: 0,
              maxWidth: 88,
            }}
          >
            {name}
          </Text>
          {hasFailure ? (
            <SymbolView
              name="exclamationmark.circle"
              size={12}
              tintColor={props.palette.statusFailed}
              type="monochrome"
            />
          ) : (
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: isWorking ? props.palette.statusRunning : props.palette.muted,
                opacity: isWorking ? 0.85 : 0.55,
                flexShrink: 0,
              }}
            />
          )}
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              flex: 1,
              minWidth: 0,
              fontFamily: "System",
              fontSize: CLUB_FONT_SIZE.label,
              lineHeight: 17,
              fontWeight: isWorking ? "500" : "400",
              color: textColor,
            }}
          >
            {displayLabel}
          </Text>
          {hasPendingRequest && props.onPressPendingRequest ? (
            <View
              style={{
                backgroundColor: props.palette.surface,
                borderColor: props.palette.statusRunning,
                borderWidth: StyleSheet.hairlineWidth,
                borderRadius: 999,
                paddingHorizontal: 7,
                paddingVertical: 2,
                flexShrink: 0,
              }}
            >
              <Text
                allowFontScaling={false}
                style={{
                  fontFamily: "System",
                  fontSize: CLUB_FONT_SIZE.micro,
                  lineHeight: 14,
                  fontWeight: "600",
                  color: props.palette.statusRunning,
                }}
              >
                <T>Handle</T>
              </Text>
            </View>
          ) : null}
          {!canStop && showsProcess ? (
            <SymbolView
              name={expanded ? "chevron.down" : "chevron.right"}
              size={10}
              tintColor={props.palette.muted}
              type="monochrome"
            />
          ) : null}
        </Pressable>
        {canStop ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Stop {name}", { name })}
              disabled={stopping}
              hitSlop={{ top: 6, bottom: 6, left: 4, right: 2 }}
              onPress={handleStop}
              style={({ pressed }) => ({
                width: 24,
                height: 24,
                borderRadius: 12,
                backgroundColor: props.palette.surface,
                borderColor: props.palette.statusFailed,
                borderWidth: StyleSheet.hairlineWidth,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                opacity: stopping ? 0.45 : pressed ? 0.65 : 1,
              })}
            >
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 1.5,
                  backgroundColor: props.palette.statusFailed,
                }}
              />
            </Pressable>
            {showsProcess ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={primaryAccessibilityLabel}
                accessibilityState={{ expanded }}
                hitSlop={{ top: 6, bottom: 6, left: 2, right: 4 }}
                onPress={handlePrimaryPress}
                style={({ pressed }) => ({
                  paddingLeft: 6,
                  paddingRight: 9,
                  paddingVertical: 9,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <SymbolView
                  name={expanded ? "chevron.down" : "chevron.right"}
                  size={10}
                  tintColor={props.palette.muted}
                  type="monochrome"
                />
              </Pressable>
            ) : (
              <View style={{ width: 9 }} />
            )}
          </>
        ) : null}
      </View>
      {showsProcess && expanded ? (
        <ClubLiveExpandedSteps
          environmentId={props.environmentId}
          steps={activity.steps}
          palette={props.palette}
        />
      ) : null}
    </View>
  );
}

/** 对话底部统一实时过程区：主责与协作者共用方案 B 极简单行过程条，实时刷新步骤并支持单 Agent 停止。 */
export function ClubActiveParticipantsFooter(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly primaryAgentId?: string | undefined;
  readonly primaryLatestRun?: ThreadFeedLatestRun | null | undefined;
  readonly primaryActiveWorkStartedAt?: string | null | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly canOperateThread?: boolean | undefined;
  readonly onPressPendingParticipant?: ((participantThreadId: ThreadId) => void) | undefined;
}) {
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const primaryShell = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(props.environmentId, props.threadId)),
  );
  const activeParticipantShells = selectActiveClubParticipantShells(
    shells,
    props.environmentId,
    props.threadId,
  );
  const primaryLive = isClubPrimaryThreadLive({
    shell: primaryShell,
    latestRun: props.primaryLatestRun,
    activeWorkStartedAt: props.primaryActiveWorkStartedAt,
  });
  const showPrimary =
    props.primaryAgentId !== undefined && (primaryLive.isWorking || primaryLive.isQueued);

  if (!showPrimary && activeParticipantShells.length === 0) return null;

  const hasActiveParticipants = activeParticipantShells.length > 0;
  return (
    <View style={{ width: "100%", paddingTop: 2, paddingBottom: 8, gap: 6 }}>
      {showPrimary && props.primaryAgentId ? (
        <ClubLiveAgentProcessRow
          key={`primary:${props.threadId}`}
          environmentId={props.environmentId}
          threadId={props.threadId}
          agentId={props.primaryAgentId}
          fallbackName={primaryShell?.title}
          presentation={localTaskAgentPresentation(props.primaryAgentId, props.primaryAgentId)}
          shell={primaryShell}
          latestRun={props.primaryLatestRun}
          activeWorkStartedAt={props.primaryActiveWorkStartedAt}
          showStopButton={props.canOperateThread === true && hasActiveParticipants}
          clubAgents={props.clubAgents}
          palette={props.palette}
        />
      ) : null}
      {activeParticipantShells.map((shell) => (
        <ClubLiveAgentProcessRow
          key={shell.id}
          environmentId={props.environmentId}
          threadId={shell.id}
          agentId={shell.club?.agentId ?? "agent"}
          fallbackName={shell.title}
          presentation={localTaskAgentPresentation(
            props.primaryAgentId,
            shell.club?.agentId ?? "agent",
          )}
          canViewFullSession={localTaskAgentCanViewSession()}
          shell={shell}
          showStopButton={props.canOperateThread === true}
          clubAgents={props.clubAgents}
          palette={props.palette}
          onPressPendingRequest={props.onPressPendingParticipant}
        />
      ))}
    </View>
  );
}

export function ClubDeliveryChips(props: {
  readonly environmentId: EnvironmentId;
  readonly deliveries: ReadonlyArray<ClubDeliveryItem>;
  readonly senderName?: string | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
}) {
  return (
    <>
      {props.deliveries.map((delivery) => (
        <ClubDeliveryChip
          key={delivery.messageId}
          environmentId={props.environmentId}
          delivery={delivery}
          senderName={props.senderName}
          clubAgents={props.clubAgents}
          palette={props.palette}
        />
      ))}
    </>
  );
}

/** 方案 A 顶部轻身份栏：28px 头像 + 17px 粗体名称（对齐会话列表）+ Agent 标签，右侧可选挂载轻量计时等元信息。 */
export function ClubAgentAuthorHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly author: ClubAuthorIdentity;
  readonly deliveries?: ReadonlyArray<ClubDeliveryItem> | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly showAgentBadge?: boolean | undefined;
  readonly trailing?: ReactNode;
}) {
  const visibleDeliveries = props.deliveries?.filter(
    (delivery) => delivery.agentId !== props.author.id,
  );
  const hasDeliveries = Boolean(visibleDeliveries && visibleDeliveries.length > 0);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        marginTop: 4,
        marginBottom: 9,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: hasDeliveries ? "wrap" : "nowrap",
          alignItems: "center",
          gap: 8,
          flex: 1,
          minWidth: 0,
        }}
      >
        <ClubAvatar
          environmentId={props.environmentId}
          avatarId={props.author.id}
          avatarUrl={props.author.avatarUrl}
          name={props.author.name}
          size={28}
          fontSize={13}
        />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            fontFamily: "System",
            fontSize: CLUB_FONT_SIZE.body,
            lineHeight: 22,
            fontWeight: "600",
            color: props.palette.ink,
            flexShrink: 1,
          }}
        >
          {props.author.name}
        </Text>
        {props.showAgentBadge !== false ? (
          <View
            style={{
              backgroundColor: props.palette.surfaceRaised,
              borderRadius: 5,
              paddingHorizontal: 6,
              paddingVertical: 2,
              flexShrink: 0,
            }}
          >
            <Text
              allowFontScaling={false}
              style={{
                fontFamily: "System",
                fontSize: CLUB_FONT_SIZE.micro,
                lineHeight: 15,
                fontWeight: "600",
                color: props.palette.muted,
              }}
            >
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a product term that stays English. */}
              Agent
            </Text>
          </View>
        ) : null}
        {hasDeliveries && visibleDeliveries ? (
          <ClubDeliveryChips
            environmentId={props.environmentId}
            deliveries={visibleDeliveries}
            clubAgents={props.clubAgents}
            palette={props.palette}
          />
        ) : null}
      </View>
      {props.trailing ? (
        <View
          style={{
            flexShrink: 0,
            maxWidth: "58%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 4,
          }}
        >
          {props.trailing}
        </View>
      ) : null}
    </View>
  );
}

/** 方案 A 内联执行计时行：将运行中/已完成计时轻量化并入头像名称同一行右对齐，避免在头像与正文间横插灰框。 */
export function ClubRunTimingRow(props: {
  readonly environmentId: EnvironmentId;
  readonly palette: ClubMobilePalette;
  readonly author?: ClubAuthorIdentity | undefined;
  readonly label: string;
  readonly running?: boolean | undefined;
  readonly failed?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly trailing?: ReactNode;
  readonly onPress?: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const displayLabel =
    sanitizeClubWorkLabel(props.label) || (props.running ? gt("Running…") : gt("Ran"));
  const isRunning = props.running === true;
  const isFailed = props.failed === true;
  const textColor = isFailed ? props.palette.statusFailed : props.palette.muted;

  const timingInner = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4.5,
        flexShrink: 1,
        minWidth: 0,
      }}
    >
      {isRunning ? (
        <View
          style={{
            width: 5.5,
            height: 5.5,
            borderRadius: 2.75,
            backgroundColor: props.palette.statusRunning,
            opacity: 0.78,
            flexShrink: 0,
          }}
        />
      ) : (
        <SymbolView
          name={isFailed ? "exclamationmark.circle" : "wrench.and.screwdriver"}
          size={11}
          tintColor={isFailed ? props.palette.statusFailed : props.palette.muted}
          type="monochrome"
        />
      )}
      <Text
        allowFontScaling={false}
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          fontFamily: "System",
          fontSize: CLUB_FONT_SIZE.caption,
          lineHeight: 16,
          fontWeight: "400",
          fontVariant: ["tabular-nums"],
          color: textColor,
          flexShrink: 1,
        }}
      >
        {displayLabel}
      </Text>
      {props.onPress ? (
        <SymbolView
          name={props.expanded ? "chevron.down" : "chevron.right"}
          size={10}
          tintColor={props.palette.muted}
          type="monochrome"
        />
      ) : null}
    </View>
  );

  const timingControl = props.onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={displayLabel}
      accessibilityState={{
        ...(props.expanded !== undefined ? { expanded: props.expanded } : {}),
        ...(props.busy !== undefined ? { busy: props.busy } : {}),
      }}
      hitSlop={{ top: 8, bottom: 8, left: 10, right: 6 }}
      onPress={() => {
        void Haptics.selectionAsync();
        props.onPress?.();
      }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 1,
        minWidth: 0,
        opacity: pressed ? 0.55 : 1,
      })}
    >
      {timingInner}
    </Pressable>
  ) : (
    timingInner
  );

  if (props.author) {
    return (
      <View style={{ width: "100%" }}>
        <ClubAgentAuthorHeader
          environmentId={props.environmentId}
          author={props.author}
          palette={props.palette}
          trailing={timingControl}
        />
        {props.trailing ? (
          <View
            style={{
              width: "100%",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 6,
              marginBottom: 6,
            }}
          >
            {props.trailing}
          </View>
        ) : null}
        {props.children}
      </View>
    );
  }

  return (
    <View style={{ width: "100%" }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 6,
          marginBottom: 6,
        }}
      >
        {timingControl}
      </View>
      {props.trailing ? (
        <View
          style={{
            width: "100%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 6,
            marginBottom: 6,
          }}
        >
          {props.trailing}
        </View>
      ) : null}
      {props.children}
    </View>
  );
}

/** 方案 A 助手去框直出容器：不加外框底色与描边，直接铺在画布上，避免与底色重合产生多余线条。 */
export function ClubAgentBubble(props: {
  readonly palette: ClubMobilePalette;
  readonly groupedWithPrevious?: boolean | undefined;
  readonly groupedWithNext?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <View
      style={{
        width: "100%",
        paddingHorizontal: 2,
      }}
    >
      {props.children}
    </View>
  );
}

export function ClubProcessBar(props: {
  readonly environmentId: EnvironmentId;
  readonly palette: ClubMobilePalette;
  readonly author?: ClubAuthorIdentity | undefined;
  readonly label: string;
  readonly labelSuffix?: string | undefined;
  readonly accessibilityLabel?: string | undefined;
  readonly accessibilityHint?: string | undefined;
  readonly icon?: ReactNode;
  readonly running?: boolean | undefined;
  readonly failed?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly trailing?: ReactNode;
  readonly onPress?: (() => void) | undefined;
  readonly onLongPress?: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const label = sanitizeClubWorkLabel(props.label) || (props.running ? gt("Running…") : gt("Ran"));
  const color = props.failed ? props.palette.statusFailed : props.palette.muted;
  const pillStyle = {
    alignSelf: "flex-start",
    maxWidth: "100%",
    minHeight: THREAD_WORK_ROW_MIN_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: props.failed ? color : "transparent",
    backgroundColor: props.running ? props.palette.statusRunningBg : props.palette.surfaceOverlay,
  } as const;
  const content = (
    <>
      {props.running && !props.failed ? (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: props.palette.statusRunning,
          }}
        />
      ) : (
        (props.icon ?? (
          <SymbolView
            name={props.failed ? "exclamationmark.circle" : "wrench.and.screwdriver"}
            size={12}
            tintColor={color}
            type="monochrome"
          />
        ))
      )}
      <Text
        numberOfLines={1}
        style={{ flexShrink: 1, fontSize: CLUB_FONT_SIZE.label, lineHeight: 17, color }}
      >
        {label}
        {props.labelSuffix}
      </Text>
      {props.trailing}
      {props.onPress ? (
        <SymbolView
          name={props.expanded ? "chevron.down" : "chevron.right"}
          size={10}
          tintColor={color}
          type="monochrome"
        />
      ) : null}
    </>
  );
  return (
    <View style={{ width: "100%", marginBottom: CLUB_PROCESS_ROW_GAP }}>
      {props.author ? (
        <ClubAgentAuthorHeader
          environmentId={props.environmentId}
          author={props.author}
          palette={props.palette}
        />
      ) : null}
      {props.onPress || props.onLongPress ? (
        <Pressable
          accessibilityRole={props.onPress ? "button" : undefined}
          accessibilityLabel={props.accessibilityLabel ?? label}
          accessibilityHint={props.accessibilityHint}
          accessibilityState={{ expanded: props.expanded, busy: props.busy }}
          hitSlop={4}
          onPress={
            props.onPress
              ? () => {
                  void Haptics.selectionAsync();
                  props.onPress?.();
                }
              : undefined
          }
          onLongPress={props.onLongPress}
          style={({ pressed }) => [pillStyle, pressed && { opacity: 0.68 }]}
        >
          {content}
        </Pressable>
      ) : (
        <View style={pillStyle}>{content}</View>
      )}
      {props.children}
    </View>
  );
}

/** 跨任务自助加入协作时的透明时间线轻提示（如 `Kobe 加入协作`），不与聊天气泡抢视觉权重。 */
export function ClubJoinNoticeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly notice: {
    readonly agentId: string;
    readonly name: string;
  };
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
}) {
  const gt = useGT();
  const profile = resolveClubAgent(props.clubAgents, props.notice.agentId);
  const displayName = profile?.name ?? props.notice.name;

  // 协作者只呈现结果气泡，不从这里进入其过程线程。
  return (
    <View
      style={{
        width: "100%",
        alignItems: "center",
        marginBottom: 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: props.palette.surfaceOverlay,
          borderColor: props.palette.hair,
          borderWidth: StyleSheet.hairlineWidth,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          maxWidth: "92%",
        }}
      >
        <ClubAvatar
          environmentId={props.environmentId}
          avatarId={props.notice.agentId}
          avatarUrl={profile?.avatarUrl}
          name={displayName}
          size={18}
          fontSize={9}
        />
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          style={{
            fontFamily: "System",
            fontSize: CLUB_FONT_SIZE.label,
            lineHeight: 16,
            fontWeight: "500",
            color: props.palette.muted,
            flexShrink: 1,
          }}
        >
          {gt("{name} joined the collaboration", { name: displayName })}
        </Text>
      </View>
    </View>
  );
}

function ClubCrossAgentStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly prefix: string;
  readonly agentId: string;
  readonly fallbackName: string;
  readonly suffix: string;
  readonly targetThreadId: ThreadId;
  readonly text: string;
  readonly defaultExpanded?: boolean | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(props.defaultExpanded === true);
  const profile = resolveClubAgent(props.clubAgents, props.agentId);
  const displayName = profile?.name ?? props.fallbackName;
  const trimmedText = props.text.trim();
  return (
    <View style={{ width: "100%", alignItems: "center", marginBottom: 10, gap: 6 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          maxWidth: "94%",
        }}
      >
        <Pressable
          accessibilityRole="button"
          disabled={!props.onOpenThread}
          onPress={() => props.onOpenThread?.(props.targetThreadId)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            flexShrink: 1,
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Text
            allowFontScaling={false}
            style={{
              fontFamily: "System",
              fontSize: CLUB_FONT_SIZE.label,
              lineHeight: 16,
              color: props.palette.muted,
            }}
          >
            {props.prefix}
          </Text>
          <ClubAvatar
            environmentId={props.environmentId}
            avatarId={props.agentId}
            avatarUrl={profile?.avatarUrl}
            name={displayName}
            size={16}
            fontSize={8}
          />
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            style={{
              fontFamily: "System",
              fontSize: CLUB_FONT_SIZE.label,
              lineHeight: 16,
              fontWeight: "500",
              color: props.palette.muted,
              flexShrink: 1,
            }}
          >
            {displayName}
            {props.suffix}
          </Text>
        </Pressable>
        {trimmedText.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? gt("Hide message") : gt("Show message")}
            onPress={() => setExpanded((value) => !value)}
            style={({ pressed }) => ({
              padding: 4,
              opacity: pressed ? 0.6 : 0.8,
            })}
          >
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={11}
              tintColor={props.palette.muted}
            />
          </Pressable>
        ) : null}
      </View>
      {expanded && trimmedText.length > 0 ? (
        <View
          style={{
            width: "92%",
            borderRadius: 12,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: props.palette.hair,
            backgroundColor: props.palette.surfaceOverlay,
            paddingHorizontal: 12,
            paddingVertical: 8,
          }}
        >
          <ClubStandaloneMarkdownContent markdown={trimmedText} onLinkPress={openClubMarkdownUrl} />
        </View>
      ) : null}
    </View>
  );
}

export function ClubCrossAgentNoticeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly notice: {
    readonly targetAgentId: string;
    readonly targetAgentName: string;
    readonly targetThreadId: ThreadId;
    readonly targetThreadKind: "dm" | "task";
    readonly targetTitle?: string | undefined;
    readonly targetTaskNumber?: number | undefined;
  };
  readonly text?: string | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const suffix =
    props.notice.targetThreadKind === "task"
      ? props.notice.targetTaskNumber !== undefined
        ? ` · ${gt("Task #{number}", { number: props.notice.targetTaskNumber })}`
        : props.notice.targetTitle
          ? ` · ${props.notice.targetTitle}`
          : ""
      : "";
  const trimmed = props.text?.trim() ?? "";
  const expandableText = trimmed === `已发消息给 ${props.notice.targetAgentName}` ? "" : trimmed;
  return (
    <ClubCrossAgentStrip
      environmentId={props.environmentId}
      prefix={gt("Sent message to")}
      agentId={props.notice.targetAgentId}
      fallbackName={props.notice.targetAgentName}
      suffix={suffix}
      targetThreadId={props.notice.targetThreadId}
      text={expandableText}
      clubAgents={props.clubAgents}
      palette={props.palette}
      onOpenThread={props.onOpenThread}
    />
  );
}

export function ClubCrossAgentSourceRow(props: {
  readonly environmentId: EnvironmentId;
  readonly source: {
    readonly agentId: string;
    readonly name: string;
    readonly sourceThreadId: ThreadId;
    readonly sourceThreadKind: "dm" | "task";
    readonly sourceTitle?: string | undefined;
    readonly sourceTaskNumber?: number | undefined;
  };
  readonly text: string;
  readonly defaultExpanded?: boolean | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const suffix =
    props.source.sourceThreadKind === "task" && props.source.sourceTaskNumber !== undefined
      ? ` · ${gt("Task #{number}", { number: props.source.sourceTaskNumber })}`
      : "";
  return (
    <ClubCrossAgentStrip
      environmentId={props.environmentId}
      prefix={gt("Message from")}
      agentId={props.source.agentId}
      fallbackName={props.source.name}
      suffix={suffix}
      targetThreadId={props.source.sourceThreadId}
      text={props.text}
      defaultExpanded={props.defaultExpanded}
      clubAgents={props.clubAgents}
      palette={props.palette}
      onOpenThread={props.onOpenThread}
    />
  );
}

/** ≥3 人任务内点对点私下传话：沿用正常 Agent 发言样式直接展示正文，仅在头部轻量标注「私下」。 */
export function ClubPrivateDeliveryNoticeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId?: TurnItemId | undefined;
  readonly notice: {
    readonly agentId: string;
    readonly name: string;
    readonly targetName: string;
  };
  readonly deliveries: ReadonlyArray<ClubDeliveryItem>;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly palette: ClubMobilePalette;
  readonly renderMarkdown?: ((markdown: string) => ReactNode) | undefined;
  readonly onSelectText?: ((text: string) => void) | undefined;
}) {
  const gt = useGT();
  const senderProfile = resolveClubAgent(props.clubAgents, props.notice.agentId);
  const privateNote = useClubPrivateNote(
    props.itemId
      ? {
          environmentId: props.environmentId,
          threadId: props.threadId,
          itemId: props.itemId,
        }
      : null,
  );
  const noteText = privateNote.data?.clubPrivateNote?.trim();
  const bubble = (
    <ClubAgentBubble palette={props.palette}>
      {noteText ? (
        props.renderMarkdown ? (
          props.renderMarkdown(noteText)
        ) : (
          <ClubStandaloneMarkdownContent markdown={noteText} onLinkPress={openClubMarkdownUrl} />
        )
      ) : (
        <Text
          allowFontScaling={false}
          style={{
            fontFamily: "System",
            fontSize: CLUB_FONT_SIZE.label,
            lineHeight: 18,
            color: props.palette.muted,
          }}
        >
          {privateNote.isPending ? gt("Loading…") : gt("Can't load this message right now")}
        </Text>
      )}
    </ClubAgentBubble>
  );

  return (
    <View style={{ width: "100%", paddingHorizontal: 0, marginBottom: 14 }}>
      <ClubAgentAuthorHeader
        environmentId={props.environmentId}
        author={{
          id: props.notice.agentId,
          name: senderProfile?.name ?? props.notice.name,
          avatarUrl: senderProfile?.avatarUrl,
        }}
        deliveries={props.deliveries}
        clubAgents={props.clubAgents}
        palette={props.palette}
        trailing={
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            style={{
              fontFamily: "System",
              fontSize: CLUB_FONT_SIZE.caption,
              lineHeight: 16,
              color: props.palette.muted,
            }}
          >
            {gt("Private", { $context: "peer-to-peer message between two agents" })}
          </Text>
        }
      />
      {noteText ? (
        <ClubMessageContextMenu
          hasText
          onCopy={() => copyTextWithHaptic(noteText)}
          onSelectText={props.onSelectText ? () => props.onSelectText?.(noteText) : undefined}
        >
          {bubble}
        </ClubMessageContextMenu>
      ) : (
        bubble
      )}
    </View>
  );
}

export interface ClubMessageMenuProps {
  readonly hasText: boolean;
  readonly onQuote?: (() => void) | undefined;
  readonly onForward?: (() => void) | undefined;
  readonly onCopy?: (() => void) | undefined;
  readonly onSelectText?: (() => void) | undefined;
  readonly canFork?: boolean | undefined;
  readonly forkBusy?: boolean | undefined;
  readonly onFork?: (() => void) | undefined;
}

function dispatchClubMessageMenuEvent(eventId: string, menu: ClubMessageMenuProps): void {
  const event = parseClubMessageMenuEvent(eventId);
  if (!event) return;
  switch (event.kind) {
    case "quote":
      menu.onQuote?.();
      return;
    case "forward":
      menu.onForward?.();
      return;
    case "copy":
      menu.onCopy?.();
      return;
    case "select":
      menu.onSelectText?.();
      return;
    case "fork":
      menu.onFork?.();
      return;
  }
}

function buildMenuActionsFromProps(
  menu: ClubMessageMenuProps,
  resolve: ReturnType<typeof useMessages>,
) {
  return buildClubMessageMenuActions(
    {
      canQuote: menu.onQuote !== undefined,
      canForward: menu.onForward !== undefined,
      hasText: menu.hasText,
      canCopy: menu.hasText && menu.onCopy !== undefined,
      canSelectText: menu.hasText && menu.onSelectText !== undefined,
      canFork: menu.canFork === true && menu.onFork !== undefined,
      forkBusy: menu.forkBusy === true,
    },
    resolve,
  );
}

/** 将 Club 消息菜单项转为 MediaActionsMenu 可合并的附加动作（供视频附件与媒体保存菜单融合）。 */
export function useClubMessageExtraMenuActions(
  menu: ClubMessageMenuProps | undefined,
): ReadonlyArray<MediaMenuExtraAction> {
  const resolve = useMessages();
  if (!menu) return [];
  const actions = buildMenuActionsFromProps(menu, resolve);
  return actions.map((action) => ({
    id: `club:${action.id}`,
    title: action.title,
    image: action.image,
    disabled: action.attributes?.disabled,
    run: () => dispatchClubMessageMenuEvent(action.id ?? "", menu),
  }));
}

/**
 * 统一的移动端消息长按原生菜单（与 Hub 群聊共用 buildClubMessageMenuActions）。
 * 默认用 Pressable 包裹非交互气泡；当子节点自身已是接收点击的 Pressable（如图片/文件卡片）时
 * 传 attachToChild，让 Android Menu.android.tsx 直接向该子节点注入 onLongPress，避免手势冲突。
 */
export function ClubMessageContextMenu(
  props: ClubMessageMenuProps & {
    readonly attachToChild?: boolean | undefined;
    readonly children: ReactNode;
  },
) {
  const resolve = useMessages();
  const actions = buildMenuActionsFromProps(props, resolve);
  if (actions.length === 0) {
    return <>{props.children}</>;
  }
  return (
    <Menu
      shouldOpenOnLongPress
      actions={actions}
      onPressAction={({ nativeEvent }) => dispatchClubMessageMenuEvent(nativeEvent.event, props)}
    >
      {props.attachToChild ? props.children : <Pressable>{props.children}</Pressable>}
    </Menu>
  );
}

/** 助手回复创建分支的共享状态与执行逻辑（供桌面风格按钮与长按菜单共用）。 */
export function useClubAssistantFork(input: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem?: OrchestrationV2ProjectedTurnItem | undefined;
  readonly sourceTitle: string;
}) {
  const gt = useGT();
  const support = useV2ItemSupport(
    input.projectedItem
      ? {
          environmentId: input.environmentId,
          sourceThreadId: input.projectedItem.sourceThreadId,
          sourceItemId: input.projectedItem.sourceItemId,
        }
      : {
          environmentId: input.environmentId,
          sourceThreadId: ThreadId.make(""),
          sourceItemId: "" as TurnItemId,
        },
  );
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, "fork from response");
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);

  const canFork =
    input.projectedItem !== undefined &&
    canForkProjectedAssistantItem({
      projectedItem: input.projectedItem,
      capabilities: support.providerSession?.capabilities,
    });
  const runId = input.projectedItem?.item.runId ?? null;
  const sourceThreadId = input.projectedItem?.sourceThreadId;

  const fork =
    canFork && runId !== null && sourceThreadId !== undefined
      ? () => {
          if (busy) return;
          const targetThreadId = ThreadId.make(uuidv4());
          setBusy(true);
          void Haptics.selectionAsync();
          void forkFromRun({
            environmentId: input.environmentId,
            input: {
              sourceThreadId,
              targetThreadId,
              runId,
              title: `${input.sourceTitle} fork`,
              creationSource: "mobile",
            },
          })
            .then(async (result) => {
              if (isAtomCommandInterrupted(result)) return;
              if (result._tag !== "Success") {
                Dialog.alert(gt("Couldn't create branch"), gt("Reconnect and try again."));
                return;
              }
              const targetThreadReady = await waitForThreadShell(
                scopeThreadRef(input.environmentId, targetThreadId),
              );
              if (!targetThreadReady) {
                Dialog.alert(
                  gt("Branch created"),
                  gt(
                    "The new thread hasn't synced to this device yet. Go back to the list and refresh to see it.",
                  ),
                );
                return;
              }
              selectDetail({
                name: "Thread",
                params: { environmentId: input.environmentId, threadId: targetThreadId },
              });
            })
            .finally(() => setBusy(false));
        }
      : undefined;

  return { canFork: fork !== undefined, busy, fork };
}

export function ClubForkableMessageMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem?: OrchestrationV2ProjectedTurnItem | undefined;
  readonly sourceTitle: string;
  readonly hasText: boolean;
  readonly onQuote?: (() => void) | undefined;
  readonly onForward?: (() => void) | undefined;
  readonly onCopy?: (() => void) | undefined;
  readonly onSelectText?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const { canFork, busy, fork } = useClubAssistantFork({
    environmentId: props.environmentId,
    projectedItem: props.projectedItem,
    sourceTitle: props.sourceTitle,
  });

  return (
    <ClubMessageContextMenu
      hasText={props.hasText}
      onQuote={props.onQuote}
      onForward={props.onForward}
      onCopy={props.onCopy}
      onSelectText={props.onSelectText}
      canFork={canFork}
      forkBusy={busy}
      onFork={fork}
    >
      {props.children}
    </ClubMessageContextMenu>
  );
}
