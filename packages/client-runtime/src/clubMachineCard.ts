import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import type { ServerUpdateState } from "./state/server.ts";

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export type ClubEnvironmentUpdateKind =
  | "incompatible"
  | "waiting-for-idle"
  | "updating"
  | "upgradable"
  | "manual-update"
  | "up-to-date"
  | "unknown";

export interface ClubEnvironmentUpdateAssessment {
  readonly kind: ClubEnvironmentUpdateKind;
  readonly currentVersion: string | null;
  readonly targetVersion: string | null;
  readonly activeTaskCount: number | null;
  readonly canAutoUpdate: boolean;
  readonly supportsIdleRestart: boolean;
}

/** How a machine runs Club; each client words it in its own language. */
export type ClubNodeMode = "desktop-auto-update" | "service-auto-update" | "manual-cli";

export function resolveClubNodeMode(
  capabilities:
    | Pick<
        ExecutionEnvironmentCapabilities,
        "serverSelfUpdate" | "desktopAppUpdate" | "clubHeadlessBuild"
      >
    | null
    | undefined,
): ClubNodeMode {
  if (
    capabilities?.serverSelfUpdate === "desktop-managed" &&
    capabilities.desktopAppUpdate === true
  ) {
    return "desktop-auto-update";
  }
  if (
    capabilities?.clubHeadlessBuild ||
    capabilities?.serverSelfUpdate === "boot-service" ||
    capabilities?.serverSelfUpdate === "respawn"
  ) {
    return "service-auto-update";
  }
  return "manual-cli";
}

export function classifyClubEnvironmentUpdate(input: {
  readonly connected: boolean;
  readonly incompatible: boolean;
  readonly serverVersion: string | null | undefined;
  readonly latestVersion: string | null;
  readonly capabilities:
    | Pick<
        ExecutionEnvironmentCapabilities,
        | "serverSelfUpdate"
        | "desktopAppUpdate"
        | "serverSelfUpdateIdleRestart"
        | "clubHeadlessBuild"
      >
    | null
    | undefined;
  readonly updateState: ServerUpdateState;
  readonly updatesDenial?: string | null | undefined;
}): ClubEnvironmentUpdateAssessment {
  const currentVersion = input.serverVersion ?? null;
  const capabilities = input.capabilities ?? undefined;
  const canAutoUpdate =
    capabilities !== undefined && !input.updatesDenial && supportsEnvironmentUpdate(capabilities);
  const supportsIdleRestart = capabilities?.serverSelfUpdateIdleRestart === true;
  const assessment = (
    kind: ClubEnvironmentUpdateKind,
    targetVersion: string | null,
    activeTaskCount: number | null = null,
  ): ClubEnvironmentUpdateAssessment => ({
    kind,
    currentVersion,
    targetVersion,
    activeTaskCount,
    canAutoUpdate,
    supportsIdleRestart,
  });

  if (input.updateState.status === "running") {
    return assessment(
      input.updateState.stage === "waiting-for-idle" ? "waiting-for-idle" : "updating",
      input.updateState.targetVersion,
      input.updateState.activeTaskCount ?? null,
    );
  }
  if (input.incompatible) return assessment("incompatible", input.latestVersion);
  if (!input.connected || currentVersion === null || input.latestVersion === null) {
    return assessment("unknown", null);
  }
  // The Club release feed describes Electron, never the embedded t3 package.
  if (!capabilities?.serverSelfUpdate || capabilities.clubHeadlessBuild)
    return assessment("unknown", null);
  if (compareSemverVersions(input.latestVersion, currentVersion) > 0) {
    return assessment(canAutoUpdate ? "upgradable" : "manual-update", input.latestVersion);
  }
  return assessment("up-to-date", null);
}

/** The most urgent update state across machines, for a summary badge. */
export type ClubComputerUpdatesBadge = "incompatible" | "waiting-for-idle" | "upgradable";

export interface ClubComputerUpdatesSummary {
  readonly incompatibleCount: number;
  readonly waitingForIdleCount: number;
  readonly updatingCount: number;
  readonly upgradableCount: number;
  readonly manualUpdateCount: number;
  readonly hasAttention: boolean;
  readonly summaryBadge: ClubComputerUpdatesBadge | null;
}

export function summarizeClubComputerUpdates(
  items: ReadonlyArray<ClubEnvironmentUpdateAssessment>,
): ClubComputerUpdatesSummary {
  const count = (kind: ClubEnvironmentUpdateKind) =>
    items.filter((item) => item.kind === kind).length;
  const incompatibleCount = count("incompatible");
  const waitingForIdleCount = count("waiting-for-idle");
  const upgradableCount = count("upgradable");
  return {
    incompatibleCount,
    waitingForIdleCount,
    updatingCount: count("updating"),
    upgradableCount,
    manualUpdateCount: count("manual-update"),
    hasAttention: incompatibleCount > 0 || waitingForIdleCount > 0 || upgradableCount > 0,
    summaryBadge:
      incompatibleCount > 0
        ? "incompatible"
        : waitingForIdleCount > 0
          ? "waiting-for-idle"
          : upgradableCount > 0
            ? "upgradable"
            : null,
  };
}

/**
 * The update line on a machine card (third line). Clients translate it; `null` means there is
 * nothing to say. Shared by desktop and mobile.
 */
export type ClubEnvironmentUpdateNotice =
  | { readonly kind: "incompatible" }
  | { readonly kind: "waiting-for-tasks"; readonly version: string; readonly taskCount: number }
  | { readonly kind: "preparing-restart"; readonly version: string }
  | { readonly kind: "updating"; readonly version: string }
  | { readonly kind: "upgradable"; readonly version: string }
  | { readonly kind: "manual-update"; readonly version: string };

export function resolveClubEnvironmentUpdateNotice(
  update: Pick<ClubEnvironmentUpdateAssessment, "kind" | "targetVersion" | "activeTaskCount">,
): ClubEnvironmentUpdateNotice | null {
  const version = update.targetVersion ?? "";
  switch (update.kind) {
    case "incompatible":
      return { kind: "incompatible" };
    case "waiting-for-idle":
      return (update.activeTaskCount ?? 0) > 0
        ? { kind: "waiting-for-tasks", version, taskCount: update.activeTaskCount ?? 0 }
        : { kind: "preparing-restart", version };
    case "updating":
    case "upgradable":
    case "manual-update":
      return { kind: update.kind, version };
    case "up-to-date":
    case "unknown":
      return null;
  }
}

export type ClubMachineDot = "connected" | "connecting" | "error" | "off";

export type ClubMachineStatusKind =
  | "unsupported"
  | "off"
  | "restarting"
  | "connected"
  | "connecting"
  | "awaiting-approval"
  | "reconnecting"
  | "error"
  | "offline"
  | "not-connected";

export interface ClubMachineStatus {
  readonly kind: ClubMachineStatusKind;
  readonly dot: ClubMachineDot;
}

/** 机器卡片第二行的连接状态；各端自行翻译。完整错误放在提示或详情里。 */
export function resolveClubMachineStatus(input: {
  readonly enabled: boolean;
  readonly phase: EnvironmentConnectionPhase;
  readonly awaitingApproval?: boolean | undefined;
  readonly restarting?: boolean | undefined;
}): ClubMachineStatus {
  if (input.phase === "unsupported") return { kind: "unsupported", dot: "error" };
  if (!input.enabled) return { kind: "off", dot: "off" };
  if (input.restarting) return { kind: "restarting", dot: "connecting" };
  switch (input.phase) {
    case "connected":
      return { kind: "connected", dot: "connected" };
    case "connecting":
      return { kind: "connecting", dot: "connecting" };
    case "reconnecting":
      return input.awaitingApproval
        ? { kind: "awaiting-approval", dot: "connecting" }
        : { kind: "reconnecting", dot: "connecting" };
    case "error":
      return { kind: "error", dot: "error" };
    case "offline":
      return { kind: "offline", dot: "off" };
    case "available":
      return { kind: "not-connected", dot: "off" };
  }
}

/**
 * 机器卡片上唯一的主操作。`upgrade-outdated` 是协议不兼容时的旧版本升级流程，
 * 由各端自己的入口执行（桌面行内执行，移动端进详情页）。`retry` 表示上次升级失败，
 * 按钮应显示为「重试」。
 */
export type ClubMachineAction =
  | { readonly kind: "upgrade"; readonly retry: boolean; readonly targetVersion: string }
  | { readonly kind: "upgrade-outdated"; readonly retry: boolean }
  | { readonly kind: "progress" }
  | { readonly kind: "enable" }
  | { readonly kind: "reconnect" };

export function resolveClubMachineAction(input: {
  readonly enabled: boolean;
  readonly phase: EnvironmentConnectionPhase;
  readonly update: Pick<ClubEnvironmentUpdateAssessment, "kind" | "targetVersion">;
  readonly canMaintain: boolean;
  readonly updateFailed: boolean;
}): ClubMachineAction | null {
  const { update } = input;
  const retry = input.updateFailed;
  if (update.kind === "updating" || update.kind === "waiting-for-idle") {
    return { kind: "progress" };
  }
  if (update.kind === "incompatible") return { kind: "upgrade-outdated", retry };
  if (!input.enabled) return { kind: "enable" };
  if (update.kind === "upgradable" && input.canMaintain && update.targetVersion) {
    return { kind: "upgrade", retry, targetVersion: update.targetVersion };
  }
  if (input.phase === "error" || input.phase === "offline" || input.phase === "available") {
    return { kind: "reconnect" };
  }
  return null;
}

/**
 * How a remote upgrade restarts the machine, for the confirmation prompt:
 * `when-idle` waits for running tasks, `desktop-restart` may interrupt them,
 * `service-restart` restarts the Club service.
 */
export type ClubComputerUpgradeRestart = "when-idle" | "desktop-restart" | "service-restart";

export function resolveClubComputerUpgradeRestart(
  capabilities: Pick<
    ExecutionEnvironmentCapabilities,
    "serverSelfUpdate" | "serverSelfUpdateIdleRestart"
  >,
): ClubComputerUpgradeRestart {
  return capabilities.serverSelfUpdateIdleRestart === true
    ? "when-idle"
    : capabilities.serverSelfUpdate === "desktop-managed"
      ? "desktop-restart"
      : "service-restart";
}

export function clubMachineStatusText(
  kind: ClubMachineStatusKind,
  resolve: MFunctionType = mFallback,
): string {
  switch (kind) {
    case "unsupported":
      return resolve(msg("Incompatible version"));
    case "off":
      return resolve(msg("Off", { $context: "machine is switched off" }));
    case "restarting":
      return resolve(msg("Restarting"));
    case "connected":
      return resolve(msg("Connected"));
    case "connecting":
      return resolve(msg("Connecting", { $context: "machine status" }));
    case "awaiting-approval":
      return resolve(msg("Waiting for approval"));
    case "reconnecting":
      return resolve(msg("Reconnecting", { $context: "machine status" }));
    case "error":
      return resolve(msg("Connection failed"));
    case "offline":
      return resolve(msg("Offline"));
    case "not-connected":
      return resolve(msg("Not connected"));
  }
}

export function clubMachineActionLabel(
  action: ClubMachineAction,
  resolve: MFunctionType = mFallback,
): string {
  switch (action.kind) {
    case "upgrade":
    case "upgrade-outdated":
      return action.retry ? resolve(msg("Retry")) : resolve(msg("Upgrade"));
    case "progress":
      return resolve(msg("Updating", { $context: "machine update in progress" }));
    case "enable":
      return resolve(msg("Enable"));
    case "reconnect":
      return resolve(msg("Reconnect"));
  }
}

export function clubEnvironmentUpdateNoticeText(
  notice: ClubEnvironmentUpdateNotice,
  resolve: MFunctionType = mFallback,
): string {
  switch (notice.kind) {
    case "incompatible":
      return resolve(msg("Version too old. Upgrade to reconnect."));
    case "waiting-for-tasks":
      return resolve(
        msg(
          "{count, plural, one {Downloaded v{version}. Restarts after {count} task finishes} other {Downloaded v{version}. Restarts after {count} tasks finish}}",
          { count: notice.taskCount, version: notice.version },
        ),
      );
    case "preparing-restart":
      return resolve(
        msg("Downloaded v{version}. Preparing to restart", { version: notice.version }),
      );
    case "updating":
      return resolve(msg("Updating to v{version}…", { version: notice.version }));
    case "upgradable":
      return resolve(msg("Version v{version} is available", { version: notice.version }));
    case "manual-update":
      return resolve(
        msg("Version v{version} is available. Update it on that machine.", {
          version: notice.version,
        }),
      );
  }
}
