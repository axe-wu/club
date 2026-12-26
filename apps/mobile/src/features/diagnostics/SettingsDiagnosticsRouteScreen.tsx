import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import { Platform, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

import { useWorkspaceState } from "../../state/workspace";
import {
  clearClubDiagnosticLogs,
  installClubDiagnosticsCapture,
  useClubDiagnosticLogs,
} from "../club/clubDiagnosticsLog";
import { useClubHubState } from "../club/clubHubClient";
import { useClubAccountAuth } from "../club/clubAccountAuth";
import { crashReportingAvailable, setCrashReportsEnabled } from "../observability/observe";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { formatActiveOtaId, readOtaRuntimeInfo } from "../updates/app-updates";
import {
  formatOtaDiagnosticLines,
  formatStartupCrashReport,
  parseStartupCrashRecords,
  type StartupCrashRecord,
} from "./crash-log-model";

const LOG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type CrashLogState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "ready"; readonly records: ReadonlyArray<StartupCrashRecord> };

class CrashLogReadError extends Schema.TaggedError<CrashLogReadError>()("CrashLogReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read the expo-updates log.";
  }
}

const crashLogAtom = Atom.make(
  Effect.tryPromise({
    try: () => Updates.readLogEntriesAsync(LOG_WINDOW_MS),
    catch: (cause) => new CrashLogReadError({ cause }),
  }).pipe(
    Effect.map((entries): CrashLogState => ({
      status: "ready",
      records: parseStartupCrashRecords(entries),
    })),
    Effect.catch((error) =>
      Effect.logWarning("[diagnostics] could not read the expo-updates log", error).pipe(
        Effect.as<CrashLogState>({ status: "unavailable" }),
      ),
    ),
  ),
).pipe(Atom.withLabel("mobile:diagnostics-crash-log"));

const UNAVAILABLE_CRASH_LOG_ATOM = Atom.make(
  AsyncResult.success<CrashLogState>({ status: "unavailable" }),
);

function useCrashLogState(): CrashLogState {
  const result = useAtomValue(Updates.isEnabled ? crashLogAtom : UNAVAILABLE_CRASH_LOG_ATOM);
  return AsyncResult.isSuccess(result) ? result.value : { status: "loading" };
}

function appIdentity() {
  return {
    version: Constants.expoConfig?.version ?? "0.0.0",
    build: Application.nativeBuildVersion ?? "dev",
  };
}

function buildClubDiagnosticReport(params: {
  readonly identity: { readonly version: string; readonly build: string };
  readonly otaInfo: ReturnType<typeof readOtaRuntimeInfo>;
  readonly hubUrl: string | null | undefined;
  readonly hubStatus: string;
  readonly clubAccountSession: ReturnType<typeof useClubAccountAuth>["session"];
  readonly environments: ReturnType<typeof useWorkspaceState>["environments"];
  readonly runtimeLogs: ReturnType<typeof useClubDiagnosticLogs>;
  readonly crashState: CrashLogState;
  readonly crashRecords: ReadonlyArray<StartupCrashRecord>;
}): string {
  // The report is a diagnostic artifact for engineers, so it keeps one fixed language.
  const lines: string[] = [
    "Club iOS 诊断报告",
    `导出时间: ${new Date().toISOString()}`,
    `应用版本: ${params.identity.version} (${params.identity.build})`,
    `系统平台: ${Platform.OS} ${String(Platform.Version)}`,
    `Club Hub: ${params.hubUrl ?? "未配置"} (${params.hubStatus})`,
    `Club: ${params.clubAccountSession ? `已登录 (${clubMemberIdentifier(params.clubAccountSession.user)?.value ?? params.clubAccountSession.user.id})` : "未登录"}`,
    "",
    ...formatOtaDiagnosticLines(params.otaInfo),
    "",
    `已关联机器 (${params.environments.length}):`,
  ];
  if (params.environments.length === 0) {
    lines.push("  (无)");
  } else {
    for (const env of params.environments) {
      lines.push(
        `  - ${env.environmentLabel} [${env.connectionState}${env.isEnabled ? "" : ", disabled"}] (${env.displayUrl || env.environmentId})${env.connectionError ? `: ${env.connectionError}` : ""}`,
      );
    }
  }
  lines.push("", `运行日志 (${params.runtimeLogs.length}):`);
  if (params.runtimeLogs.length === 0) {
    lines.push("  (无记录)");
  } else {
    for (const entry of params.runtimeLogs.slice(0, 60)) {
      lines.push(`  [${entry.timestamp}] [${entry.level.toUpperCase()}] ${entry.message}`);
    }
  }
  lines.push("", "启动崩溃记录:");
  if (params.crashState.status === "ready") {
    lines.push(formatStartupCrashReport(params.crashRecords, params.identity));
  } else {
    lines.push("  当前构建未启用 expo-updates 启动崩溃通道，以上运行日志已包含近期异常。");
  }
  return lines.join("\n");
}

export function SettingsDiagnosticsRouteScreen() {
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const crashState = useCrashLogState();
  const runtimeLogs = useClubDiagnosticLogs();
  const clubAccount = useClubAccountAuth();
  const hubState = useClubHubState();
  const { environments } = useWorkspaceState();
  const [copied, setCopied] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensure diagnostic capture is installed when diagnostics screen mounts
  useEffect(() => {
    installClubDiagnosticsCapture();
  }, []);

  const identity = appIdentity();
  const otaInfo = readOtaRuntimeInfo();
  const activeOtaId = formatActiveOtaId(otaInfo);
  const crashRecords = crashState.status === "ready" ? crashState.records : [];

  const getReport = () =>
    buildClubDiagnosticReport({
      identity,
      otaInfo,
      hubUrl: clubAccount.hubUrl,
      hubStatus: hubState.status,
      clubAccountSession: clubAccount.session,
      environments,
      runtimeLogs,
      crashState,
      crashRecords,
    });

  const copyReport = async () => {
    const ok = await tryCopyTextWithHaptic(getReport(), {
      target: "diagnostic report",
    });
    if (ok) setCopied(true);
  };

  const shareReport = async () => {
    try {
      await Share.share({
        title: gt("{product} iOS diagnostic logs", { product: "Club" }),
        message: getReport(),
      });
    } catch {
      // 用户取消系统分享无需报错。
    }
  };

  const connectedCount = environments.filter(
    (entry) => entry.isEnabled && entry.connectionState === "connected",
  ).length;

  return (
    <SettingsScreen title={gt("Diagnostic logs")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt("Runtime environment")}>
          <SummaryRow
            label={gt("App version")}
            value={`${identity.version} (${identity.build})`}
            first
          />
          <SummaryRow label={gt("System version")} value={`iOS ${String(Platform.Version)}`} />
          <SummaryRow
            // oxlint-disable-next-line t3code/no-untranslated-copy -- Club Hub is the product name.
            label="Club Hub"
            value={
              hubState.status === "connected"
                ? gt("Connected")
                : hubState.status === "connecting"
                  ? gt("Connecting", { $context: "Club Hub connection status" })
                  : gt("Not connected")
            }
          />
          <SummaryRow
            label={gt("Online machines")}
            value={`${connectedCount} / ${environments.length}`}
          />
          <SummaryRow
            label={gt("OTA update")}
            value={
              !otaInfo.isEnabled
                ? gt("Disabled")
                : activeOtaId
                  ? gt("OTA {id}", { id: activeOtaId })
                  : gt("Built-in")
            }
          />
          {otaInfo.runtimeVersion ? (
            <SummaryRow label={gt("Runtime version")} value={otaInfo.runtimeVersion} />
          ) : null}
        </SettingsSection>

        <View className="gap-3">
          <SettingsSection title={gt("Export and actions")}>
            <SettingsActionRow
              icon={copied ? "checkmark" : "doc.on.doc"}
              label={copied ? gt("Diagnostic report copied") : gt("Copy diagnostic report")}
              onPress={() => void copyReport()}
            />
            <SettingsActionRow
              icon="square.and.arrow.up"
              label={gt("Share / export logs")}
              onPress={() => void shareReport()}
            />
            {runtimeLogs.length > 0 ? (
              <SettingsActionRow
                icon="trash"
                label={gt("Clear runtime logs")}
                onPress={() => {
                  clearClubDiagnosticLogs();
                  setCopied(false);
                }}
              />
            ) : null}
          </SettingsSection>
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            {gt(
              "The diagnostic report hides sign-in credentials automatically. It includes the app version, connection status, and recent runtime errors, and you can copy it or send it through the system share sheet for troubleshooting.",
            )}
          </Text>
        </View>

        <SettingsSection title={gt("Runtime logs ({count})", { count: runtimeLogs.length })}>
          {runtimeLogs.length === 0 ? (
            <EmptyState
              icon="checkmark.circle"
              title={gt("No error logs")}
              detail={gt("No warnings or errors have been captured in this session yet.")}
            />
          ) : (
            runtimeLogs.slice(0, 30).map((entry, index) => (
              <View
                key={entry.id}
                className={index === 0 ? "gap-1 p-4" : "gap-1 border-t border-border-subtle p-4"}
              >
                <Text className="text-xs text-foreground-muted">
                  {`${new Date(entry.timestamp).toLocaleTimeString()} · ${entry.level.toUpperCase()}`}
                </Text>
                <Text
                  selectable
                  className={
                    entry.level === "error"
                      ? "font-mono text-xs leading-snug text-danger-foreground"
                      : "font-mono text-xs leading-snug text-foreground"
                  }
                >
                  {entry.message}
                </Text>
              </View>
            ))
          )}
        </SettingsSection>

        {crashState.status === "loading" || crashRecords.length > 0 ? (
          <SettingsSection title={gt("Startup crash records")}>
            {crashState.status === "loading" ? (
              <View className="items-center gap-3 px-6 py-8">
                <AppActivityIndicator />
                <Text className="text-center text-sm text-foreground-muted">
                  {gt("Reading startup logs…")}
                </Text>
              </View>
            ) : (
              crashRecords.map((record, index) => (
                <CrashRow key={record.timestamp} record={record} first={index === 0} />
              ))
            )}
          </SettingsSection>
        ) : null}

        {crashReportingAvailable ? <CrashReportsSetting /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function SummaryRow(props: {
  readonly label: string;
  readonly value: string;
  readonly first?: boolean;
}) {
  return (
    <View
      className={
        props.first
          ? "flex-row items-center justify-between gap-3 px-4 py-3"
          : "flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3"
      }
    >
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <Text numberOfLines={1} className="shrink text-sm font-t3-medium text-foreground">
        {props.value}
      </Text>
    </View>
  );
}

function CrashReportsSetting() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  // One change at a time, so a slow save never turns sending back on after a later opt-out.
  const [saving, setSaving] = useState(false);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const enabled = AsyncResult.isSuccess(preferences)
    ? preferences.value.crashReportsEnabled !== false
    : true;

  const change = (value: boolean) => {
    setSaving(true);
    if (!value) void setCrashReportsEnabled(false);
    savePreferences({ crashReportsEnabled: value })
      .then((result) => {
        if (result._tag === "Failure") {
          console.warn("[diagnostics] could not save the crash report setting", result.cause);
          return value ? undefined : setCrashReportsEnabled(true);
        }
        return value ? setCrashReportsEnabled(true) : undefined;
      })
      .catch((error: unknown) => {
        console.warn("[diagnostics] could not apply the crash report setting", error);
      })
      .finally(() => setSaving(false));
  };

  return (
    <View className="gap-3">
      <SettingsSection title={gt("Crash reporting")}>
        <SettingsSwitchRow
          icon="tray.and.arrow.up"
          label={gt("Send crash reports automatically")}
          disabled={!ready || saving}
          value={enabled}
          onValueChange={change}
        />
      </SettingsSection>
    </View>
  );
}

function EmptyState(props: {
  readonly icon: "exclamationmark.triangle" | "checkmark.circle";
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <View className="items-center gap-2 px-6 py-8">
      <SymbolView
        name={props.icon}
        size={28}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="text-center text-base text-foreground">{props.title}</Text>
      <Text className="text-center text-sm text-foreground-muted">{props.detail}</Text>
    </View>
  );
}

function CrashRow(props: { readonly record: StartupCrashRecord; readonly first: boolean }) {
  const { record } = props;
  return (
    <View className={props.first ? "gap-1.5 p-4" : "gap-1.5 border-t border-border-subtle p-4"}>
      <Text className="text-xs text-foreground-muted">
        {new Date(record.timestamp).toLocaleString()}
      </Text>
      <Text selectable className="text-base leading-snug text-danger-foreground">
        {record.description}
      </Text>
      {record.frames.length > 0 ? (
        <Text selectable className="font-mono text-xs leading-snug text-foreground-muted">
          {record.frames.slice(0, 4).join("\n")}
        </Text>
      ) : null}
    </View>
  );
}
