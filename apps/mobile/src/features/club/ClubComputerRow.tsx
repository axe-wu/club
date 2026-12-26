import { useAtomValue } from "@effect/atom-react";
import {
  classifyClubEnvironmentUpdate,
  type ClubMachineDot,
  resolveClubComputerUpgradeRestart,
  resolveClubEnvironmentUpdateNotice,
  resolveClubMachineAction,
  resolveClubMachineStatus,
} from "@t3tools/client-runtime/club-machine-card";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "./ClubText";
import * as Dialog from "../../components/ui/Dialog";
import { m as resolveMessage } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useConnectionDiagnosis } from "../connection/ConnectionDiagnosisDetails";
import {
  ConnectionStatusDot,
  type ConnectionStatusDotState,
} from "../connection/ConnectionStatusDot";
import { canMaintainEnvironment } from "../settings/environment-maintenance";
import { useClubDesktopLatestRelease } from "./clubDesktopUpdates";
import { localizeClubDiagnosis } from "./clubConnectionText";
import {
  clubEnvironmentUpdateNoticeText,
  clubMachineActionLabel,
  clubMachineStatusText,
} from "@t3tools/client-runtime/club-machine-card";
import { clubComputerUpgradePromptText } from "./clubMachineCardText";
import { useClubMobilePalette } from "./clubTheme";

const DOT_STATE: Record<ClubMachineDot, ConnectionStatusDotState> = {
  connected: "connected",
  connecting: "connecting",
  error: "error",
  off: "available",
};

// 与桌面端「机器」页 ClubMachineRow 同一层次：名称 / 状态·版本 / 更新说明，右侧唯一主操作。
export function ClubComputerRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly showDisplayUrl?: boolean;
  readonly onOpen: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onReconnect: (environmentId: EnvironmentId) => void;
}) {
  const { environment } = props;
  const environmentId = environment.environmentId;
  const messages = useMessages();
  const palette = useClubMobilePalette();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const { latestVersion } = useClubDesktopLatestRelease(true);
  const [pending, setPending] = useState(false);

  const phase = environment.connectionState;
  const connected = environment.isEnabled && phase === "connected";
  const capabilities = serverConfig?.environment.capabilities;
  const update = classifyClubEnvironmentUpdate({
    connected,
    incompatible: phase === "unsupported" || presentation?.entry.serverUpdateRequired === true,
    serverVersion: serverConfig?.environment.serverVersion,
    latestVersion,
    capabilities,
    updateState,
    updatesDenial: managedUpdatesDenial(serverConfig?.managedPolicy, messages),
  });
  const status = resolveClubMachineStatus({
    enabled: environment.isEnabled,
    phase,
    restarting: updateState.status === "running" && updateState.stage === "resuming",
  });
  const action = resolveClubMachineAction({
    enabled: environment.isEnabled,
    phase,
    update,
    canMaintain:
      !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected),
    updateFailed: updateState.status === "failed",
  });

  const { diagnosis: rawDiagnosis } = useConnectionDiagnosis(environmentId, presentation);
  const diagnosis = rawDiagnosis
    ? localizeClubDiagnosis(rawDiagnosis, environment.environmentLabel)
    : null;
  const failureText =
    updateState.status === "failed" ? serverUpdateFailureText(updateState, messages) : null;
  const updateNotice = resolveClubEnvironmentUpdateNotice(update);
  const updateText = updateNotice ? clubEnvironmentUpdateNoticeText(updateNotice, messages) : null;
  const note = failureText ?? diagnosis?.headline ?? updateText;
  const noteTone =
    failureText || (diagnosis && !updateText) || update.kind === "incompatible"
      ? "text-danger-foreground"
      : update.kind === "upgradable" || update.kind === "waiting-for-idle"
        ? "text-warning-foreground"
        : "text-foreground-muted";
  const statusLine = [
    clubMachineStatusText(status.kind, messages),
    capabilities?.clubHeadlessBuild?.slice(0, 12) ??
      (update.currentVersion ? `v${update.currentVersion}` : null),
  ]
    .filter(Boolean)
    .join(" · ");

  const startUpgrade = async (targetVersion: string) => {
    if (!capabilities) return;
    setPending(true);
    const result = await updateServer({
      environmentId,
      input: {
        targetVersion,
        ...(capabilities.serverSelfUpdateIdleRestart === true
          ? { restartPolicy: "when-idle" as const }
          : {}),
      },
    });
    setPending(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        messages(msg("Upgrade failed")),
        cause instanceof Error
          ? (errorDisplayMessage(cause, resolveMessage) ?? cause.message)
          : messages(msg("The upgrade didn't finish. Try again later.")),
      );
    }
  };

  const pressAction = () => {
    if (!action || pending) return;
    switch (action.kind) {
      case "upgrade-outdated":
        props.onOpen(environmentId);
        return;
      case "enable":
        props.onSetEnabled(environmentId, true);
        return;
      case "reconnect":
        props.onReconnect(environmentId);
        return;
      case "progress":
        return;
      case "upgrade": {
        if (!capabilities) return;
        const prompt = clubComputerUpgradePromptText(
          {
            label: environment.environmentLabel,
            targetVersion: action.targetVersion,
            restart: resolveClubComputerUpgradeRestart(capabilities),
          },
          messages,
        );
        Dialog.alert(prompt.title, prompt.message, [
          { text: messages(msg("Cancel")), style: "cancel" },
          {
            text: messages(msg("Upgrade")),
            onPress: () => void startUpgrade(action.targetVersion),
          },
        ]);
      }
    }
  };

  const actionLabel = action ? clubMachineActionLabel(action, messages) : null;
  const busy = pending || action?.kind === "progress";
  const prominent = action?.kind === "upgrade" || action?.kind === "upgrade-outdated";

  return (
    <View className="flex-row items-center gap-3 bg-grouped-card py-3 pr-1 pl-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={messages(msg("Manage {name}", { name: environment.environmentLabel }))}
        onPress={() => props.onOpen(environmentId)}
        className="min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
      >
        <View className="h-9 w-9 items-center justify-center rounded-[10px] bg-subtle">
          <EnvironmentMachineSymbol
            kind={resolveEnvironmentMachineKind(serverConfig)}
            size={17}
            tintColorClassName="accent-foreground-muted"
          />
        </View>
        <View className={cn("min-w-0 flex-1 gap-0.5", status.dot === "off" && "opacity-60")}>
          <Text className="text-base font-t3-bold leading-snug text-foreground" numberOfLines={1}>
            {environment.environmentLabel}
          </Text>
          {props.showDisplayUrl && environment.displayUrl ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {environment.displayUrl}
            </Text>
          ) : null}
          <View className="flex-row items-center gap-1.5">
            <ConnectionStatusDot state={DOT_STATE[status.dot]} pulse={false} size={7} />
            <Text numberOfLines={1} className="min-w-0 flex-shrink text-xs text-foreground-muted">
              {statusLine}
            </Text>
          </View>
          {note ? (
            <Text numberOfLines={2} className={cn("text-xs", noteTone)}>
              {note}
            </Text>
          ) : null}
        </View>
      </Pressable>

      {action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${actionLabel} ${environment.environmentLabel}`}
          accessibilityState={{ disabled: busy, busy }}
          disabled={busy}
          onPress={pressAction}
          style={({ pressed }) => ({
            minHeight: 30,
            paddingHorizontal: 12,
            borderRadius: 15,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            backgroundColor: prominent && !busy ? palette.statusRunning : palette.statusRunningBg,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          {busy ? <ActivityIndicator size="small" color={palette.statusRunning} /> : null}
          <Text
            style={{
              fontSize: 13,
              fontWeight: "600",
              color: prominent && !busy ? palette.onStatus : palette.statusRunning,
            }}
          >
            {pending ? clubMachineActionLabel({ kind: "progress" }, messages) : actionLabel}
          </Text>
        </Pressable>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={messages(msg("Manage {name}", { name: environment.environmentLabel }))}
        onPress={() => props.onOpen(environmentId)}
        style={{ minWidth: 28, minHeight: 44, alignItems: "center", justifyContent: "center" }}
      >
        <SymbolView
          name="chevron.right"
          size={12}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}
