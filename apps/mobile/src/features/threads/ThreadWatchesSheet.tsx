import { useAtomValue } from "@effect/atom-react";
import { extractClubHubTaskRoomId } from "@t3tools/client-runtime/club-hub-tasks";
import {
  collectCreatedWatchThreadIds,
  describeExternalWatchSchedule,
  formatClubWatchCadence,
  formatWorkflowRunWatchHeadline,
  isGenericExternalWatchTitle,
  selectClubThreadWatches,
  type ClubThreadWatchSelection,
} from "@t3tools/client-runtime/external-scheduled-task-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { PROVIDER_DISPLAY_NAMES, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { formatClubUpcomingTime } from "@t3tools/shared/clubDisplayTime";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { MessageResolver } from "../../i18n/messages";
import { useNowMinuteMs } from "../../lib/clock";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  environmentThreadShells,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { FloatingWatchesPill } from "./floating-working-control";
import { useOpenThreadInspector } from "./thread-inspector-navigation";

type WatchTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const EMPTY_WATCH_SELECTION: ClubThreadWatchSelection = {
  watches: [],
  externalWatches: [],
  workflowRuns: [],
  totalCount: 0,
  runningCount: 0,
  pausedCount: 0,
};

export function useClubThreadWatchSummary(target: WatchTarget | null): ClubThreadWatchSelection {
  const scheduledTasksQuery = useEnvironmentQuery(
    target
      ? serverEnvironment.scheduledTasksLive({ environmentId: target.environmentId, input: {} })
      : null,
  );
  const allThreads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const threadState = useEnvironmentThread(target?.environmentId ?? null, target?.threadId ?? null);
  if (target === null) return EMPTY_WATCH_SELECTION;
  const envThreads = allThreads.filter((thread) => thread.environmentId === target.environmentId);
  const created = collectCreatedWatchThreadIds(Option.getOrUndefined(threadState.data)?.turnItems);
  return selectClubThreadWatches({
    threadId: target.threadId,
    tasks: scheduledTasksQuery.data?.tasks,
    externalTasks: scheduledTasksQuery.data?.externalTasks,
    threads: envThreads,
    extraThreadIds: created,
  });
}

export function resolveWatchPillSegment(
  summary: Pick<
    ClubThreadWatchSelection,
    "workflowRuns" | "totalCount" | "runningCount" | "pausedCount"
  >,
  resolve: MessageResolver,
): FloatingWatchesPill | null {
  if (summary.totalCount <= 0) return null;
  const singleWorkflow =
    summary.totalCount === 1 && summary.workflowRuns.length === 1
      ? summary.workflowRuns[0]!.watch
      : null;
  const label =
    singleWorkflow !== null
      ? formatWorkflowRunWatchHeadline(singleWorkflow, resolve)
      : resolve(
          msg("{count, plural, one {{count} watch} other {{count} watches}}", {
            count: summary.totalCount,
          }),
        );
  return {
    count: summary.totalCount,
    runningCount: summary.runningCount,
    pausedCount: summary.pausedCount,
    icon: summary.workflowRuns.length > 0 ? "eye" : "clock",
    label,
    compactLabel: String(summary.totalCount),
    accessibilityLabel: resolve(
      msg("Open watches, {label}", {
        label,
      }),
    ),
  };
}

function WatchSourceBadge(props: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const isHub = extractClubHubTaskRoomId(props.thread) !== null;
  const label = isHub
    ? gt("Group task")
    : props.thread.source.taskNumber !== undefined
      ? gt("Task #{number}", { number: props.thread.source.taskNumber })
      : null;
  if (!label) return null;
  return (
    <View className="shrink-0 rounded-full bg-subtle px-2 py-0.5">
      <Text className="font-t3-medium text-2xs text-foreground-muted" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

interface WatchRowItemProps {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleTone?: "muted" | "warning";
  readonly upcomingTime?: string | null;
  readonly icon: ReactNode;
  readonly sourceThread?: EnvironmentThreadShell | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly body?: ReactNode;
  readonly actions: ReactNode;
}

function WatchRowItem(props: WatchRowItemProps) {
  return (
    <View className="border-b border-border py-3.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.title}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
        className="flex-row items-center gap-3 active:opacity-70"
      >
        <View className="w-5 items-center justify-center">{props.icon}</View>
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center gap-1.5">
            <Text className="shrink font-t3-medium text-sm text-foreground" numberOfLines={1}>
              {props.title}
            </Text>
            {props.sourceThread ? <WatchSourceBadge thread={props.sourceThread} /> : null}
          </View>
          <Text
            className={
              props.subtitleTone === "warning"
                ? "text-xs text-warning-foreground"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {props.subtitle}
          </Text>
        </View>
        {props.upcomingTime ? (
          <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
            {props.upcomingTime}
          </Text>
        ) : null}
        <SymbolView
          name={props.expanded ? "chevron.down" : "chevron.right"}
          size={11}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {props.expanded ? (
        <View className="mt-2.5 gap-2.5 pl-8">
          {props.body}
          <View className="flex-row flex-wrap items-center gap-2">{props.actions}</View>
        </View>
      ) : null}
    </View>
  );
}

export function ThreadWatchesSheet({ route }: StaticScreenProps<WatchTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const resolve = useMessages();
  const nowMs = useNowMinuteMs();

  const summary = useClubThreadWatchSummary(target);
  const allThreads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const threadsById = new Map<string, EnvironmentThreadShell>();
  for (const thread of allThreads) {
    if (thread.environmentId === target.environmentId) {
      threadsById.set(thread.id, thread);
    }
  }

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const canManageWatches = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(target.environmentId),
  );
  const deleteScheduledTask = useAtomCommand(
    serverEnvironment.deleteScheduledTask,
    "cancel club watch task",
  );
  const dismissExternalTask = useAtomCommand(
    serverEnvironment.dismissExternalScheduledTask,
    "dismiss external watch task",
  );
  const setScheduledTaskEnabled = useAtomCommand(
    serverEnvironment.setScheduledTaskEnabled,
    "resume club watch task",
  );
  const watchWorkflowRun = useAtomCommand(
    threadEnvironment.watchWorkflowRun,
    "cancel workflow run watch",
  );

  const runAction = async (
    id: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
    errorTitle: string,
  ) => {
    if (busyIds.has(id)) return;
    setBusyIds((prev) => new Set(prev).add(id));
    const result = await action().finally(() => {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(errorTitle, gt("Try again."));
    }
  };

  const openSourceThread = (threadId: ThreadId) => {
    void Haptics.selectionAsync();
    if (
      openInspector(target, {
        type: "thread",
        environmentId: target.environmentId,
        threadId,
      })
    ) {
      return;
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: target.environmentId,
        threadId,
      }),
    );
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {summary.totalCount === 0 ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>No active watches right now.</T>
        </Text>
      ) : (
        <>
          {summary.workflowRuns.map((item) => {
            const { watch } = item;
            const headline = formatWorkflowRunWatchHeadline(watch, resolve);
            const sourceThread =
              item.threadId !== target.threadId ? threadsById.get(item.threadId) : undefined;
            const subtitle = watch.headBranch
              ? `${watch.repository} · ${watch.headBranch}`
              : watch.repository;
            return (
              <WatchRowItem
                key={item.id}
                title={headline}
                subtitle={subtitle}
                icon={
                  <SymbolView
                    name={{ ios: "eye", android: "visibility" }}
                    size={16}
                    tintColorClassName="accent-primary"
                    type="monochrome"
                  />
                }
                sourceThread={sourceThread}
                expanded={expandedId === item.id}
                onToggle={() => {
                  void Haptics.selectionAsync();
                  setExpandedId(expandedId === item.id ? null : item.id);
                }}
                actions={
                  <>
                    <Button
                      label={gt("Open in GitHub Actions")}
                      size="compact"
                      tone="secondary"
                      onPress={() => void Linking.openURL(watch.url)}
                    />
                    {sourceThread ? (
                      <Button
                        label={gt("Open source thread")}
                        size="compact"
                        tone="secondary"
                        onPress={() => openSourceThread(sourceThread.id)}
                      />
                    ) : null}
                    {canManageWatches ? (
                      <Button
                        label={gt("Cancel watch")}
                        size="compact"
                        tone="danger"
                        disabled={busyIds.has(item.id)}
                        onPress={() =>
                          Dialog.confirm({
                            title: gt("Cancel watch “{title}”", { title: headline }),
                            confirmText: gt("Cancel watch"),
                            destructive: true,
                            onConfirm: () =>
                              void runAction(
                                item.id,
                                () =>
                                  watchWorkflowRun({
                                    environmentId: target.environmentId,
                                    input: {
                                      threadId: item.threadId,
                                      host: watch.host,
                                      repository: watch.repository,
                                      runId: watch.runId,
                                      watching: false,
                                    },
                                  }),
                                gt("Couldn't cancel this watch"),
                              ),
                          })
                        }
                      />
                    ) : null}
                  </>
                }
              />
            );
          })}
          {summary.watches.map((watch) => {
            const busy = busyIds.has(watch.id);
            const running = watch.lastRunStatus === "running";
            const pausedByLimit =
              !watch.enabled && watch.club?.pausedReason === "agent_usage_limit";
            const sourceThread =
              watch.threadId !== null && watch.threadId !== target.threadId
                ? threadsById.get(watch.threadId)
                : undefined;
            const upcomingSource =
              watch.nextRunAt ?? (watch.schedule.type === "once" ? watch.schedule.runAt : null);
            const upcomingTime =
              !pausedByLimit && !running && upcomingSource
                ? formatClubUpcomingTime(upcomingSource, nowMs) || null
                : null;
            const subtitle = pausedByLimit
              ? gt("Paused · Usage limit")
              : running
                ? gt("Running…", { $context: "watch task status" })
                : formatClubWatchCadence(watch.schedule, resolve);
            return (
              <WatchRowItem
                key={watch.id}
                title={watch.title}
                subtitle={subtitle}
                subtitleTone={pausedByLimit ? "warning" : "muted"}
                upcomingTime={upcomingTime}
                icon={
                  running ? (
                    <AppActivityIndicator size="small" colorClassName="accent-foreground" />
                  ) : (
                    <SymbolView
                      name="clock"
                      size={16}
                      tintColorClassName={
                        pausedByLimit ? "accent-warning-foreground" : "accent-foreground-muted"
                      }
                      type="monochrome"
                    />
                  )
                }
                sourceThread={sourceThread}
                expanded={expandedId === watch.id}
                onToggle={() => {
                  void Haptics.selectionAsync();
                  setExpandedId(expandedId === watch.id ? null : watch.id);
                }}
                body={
                  watch.prompt.trim().length > 0 ? (
                    <Text className="text-xs leading-5 text-foreground-secondary">
                      {watch.prompt}
                    </Text>
                  ) : null
                }
                actions={
                  <>
                    {pausedByLimit && canManageWatches ? (
                      <Button
                        label={gt("Resume")}
                        size="compact"
                        disabled={busy}
                        onPress={() =>
                          void runAction(
                            watch.id,
                            () =>
                              setScheduledTaskEnabled({
                                environmentId: target.environmentId,
                                input: { id: watch.id, enabled: true },
                              }),
                            gt("Couldn't resume this watch"),
                          )
                        }
                      />
                    ) : null}
                    {sourceThread ? (
                      <Button
                        label={gt("Open source thread")}
                        size="compact"
                        tone="secondary"
                        onPress={() => openSourceThread(sourceThread.id)}
                      />
                    ) : null}
                    {canManageWatches ? (
                      <Button
                        label={gt("Cancel watch")}
                        size="compact"
                        tone="danger"
                        disabled={busy}
                        onPress={() =>
                          Dialog.confirm({
                            title: gt("Cancel watch “{title}”", { title: watch.title }),
                            confirmText: gt("Cancel watch"),
                            destructive: true,
                            onConfirm: () =>
                              void runAction(
                                watch.id,
                                () =>
                                  deleteScheduledTask({
                                    environmentId: target.environmentId,
                                    input: { id: watch.id },
                                  }),
                                gt("Couldn't cancel this watch"),
                              ),
                          })
                        }
                      />
                    ) : null}
                  </>
                }
              />
            );
          })}
          {summary.externalWatches.map((watch) => {
            const runtimeLabel =
              PROVIDER_DISPLAY_NAMES[watch.providerDriver] ?? watch.providerDriver;
            const scheduleDisplay = describeExternalWatchSchedule(watch, resolve, nowMs);
            const sourceThread =
              watch.threadId !== target.threadId ? threadsById.get(watch.threadId) : undefined;
            const sourceTitle = sourceThread?.title.trim();
            const primaryTitle = sourceTitle
              ? sourceTitle
              : isGenericExternalWatchTitle(watch.title)
                ? gt("Scheduled watch")
                : watch.title;
            const subtitle =
              watch.status === "paused"
                ? `${scheduleDisplay.cadence} · ${gt("Paused")}`
                : scheduleDisplay.cadence;
            const upcomingTime = watch.status === "paused" ? null : scheduleDisplay.upcomingTime;
            const detailSummary =
              watch.promptSummary && watch.promptSummary.trim() !== primaryTitle
                ? watch.promptSummary.trim()
                : !isGenericExternalWatchTitle(watch.title) && watch.title.trim() !== primaryTitle
                  ? watch.title.trim()
                  : null;
            return (
              <WatchRowItem
                key={watch.id}
                title={primaryTitle}
                subtitle={subtitle}
                upcomingTime={upcomingTime}
                icon={
                  <SymbolView
                    name="clock"
                    size={16}
                    tintColorClassName={
                      watch.status === "paused"
                        ? "accent-warning-foreground"
                        : "accent-foreground-muted"
                    }
                    type="monochrome"
                  />
                }
                sourceThread={sourceThread}
                expanded={expandedId === watch.id}
                onToggle={() => {
                  void Haptics.selectionAsync();
                  setExpandedId(expandedId === watch.id ? null : watch.id);
                }}
                body={
                  <>
                    {detailSummary ? (
                      <Text className="text-xs leading-5 text-foreground-secondary">
                        {detailSummary}
                      </Text>
                    ) : null}
                    <Text className="text-2xs text-foreground-muted">
                      {watch.lifetime === "session"
                        ? `${gt("Managed by {runtime}", { runtime: runtimeLabel })} · ${gt("Session only")}`
                        : gt("Managed by {runtime}", { runtime: runtimeLabel })}
                    </Text>
                  </>
                }
                actions={
                  <>
                    {sourceThread ? (
                      <Button
                        label={gt("Open source thread")}
                        size="compact"
                        tone="secondary"
                        onPress={() => openSourceThread(sourceThread.id)}
                      />
                    ) : null}
                    {canManageWatches ? (
                      <Button
                        label={gt("Hide record")}
                        size="compact"
                        tone="secondary"
                        disabled={busyIds.has(watch.id)}
                        onPress={() =>
                          void runAction(
                            watch.id,
                            () =>
                              dismissExternalTask({
                                environmentId: target.environmentId,
                                input: { id: watch.id },
                              }),
                            gt("Could not remove record"),
                          )
                        }
                      />
                    ) : null}
                  </>
                }
              />
            );
          })}
        </>
      )}
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={summary.totalCount > 0 ? `${gt("Watches")} (${summary.totalCount})` : gt("Watches")}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
