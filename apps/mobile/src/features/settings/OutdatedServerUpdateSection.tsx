import { useGT, useMessages } from "gt-react-native";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import {
  describeOutdatedServer,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { recordClubDesktopLatestVersion } from "../club/clubDesktopUpdates";
import { getActiveClubHubEnvironment } from "../club/clubHubEnvironment";
import { isClubMobileApp } from "../club/clubMode";
import { SettingsSection } from "./components/SettingsSection";
import { supportsEnvironmentUpdate } from "@t3tools/client-runtime/club-machine-card";
import {
  environmentReleaseCheckAtom,
  releaseCheckError,
  releaseCheckValue,
} from "./environmentUpdateCheck";

export function OutdatedServerUpdateSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const describe = useAtomCommand(describeOutdatedServer, { reportFailure: false });
  const update = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const state = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const [checkResult, startCheck] = useAtom(environmentReleaseCheckAtom(environmentId));
  const [descriptor, setDescriptor] = useState<ExecutionEnvironmentDescriptor | null>(null);
  const [deferredNotice, setDeferredNotice] = useState<{
    readonly version: string;
    readonly activeCount: number;
  } | null>(null);
  const autoCheckedRef = useRef(false);
  const release = releaseCheckValue(checkResult);
  const checking = checkResult.waiting;
  // Starting an update replaces a failed check's message with the update's own state.
  const [checkErrorDismissed, setCheckErrorDismissed] = useState(false);
  const error = checkErrorDismissed ? null : releaseCheckError(checkResult);
  const busy = checking || state.status === "running";
  const canAutoUpdate = descriptor !== null && supportsEnvironmentUpdate(descriptor.capabilities);

  function check() {
    if (busy) return;
    setCheckErrorDismissed(false);
    setDeferredNotice(null);
    const readVersion = async () => {
      const description = await describe(environmentId);
      if (AsyncResult.isFailure(description)) throw squashAtomCommandFailure(description);
      setDescriptor(description.value);
      return description.value.serverVersion;
    };
    if (isClubMobileApp()) {
      const clubEnvironment = getActiveClubHubEnvironment();
      startCheck({
        readVersion,
        clubEnvironment,
        onLatestVersion: (latest) => recordClubDesktopLatestVersion(clubEnvironment, latest),
      });
      return;
    }
    startCheck(readVersion);
  }

  const checkOnMount = useEffectEvent(() => {
    if (autoCheckedRef.current || release !== null || checking) return;
    autoCheckedRef.current = true;
    check();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the outdated host's descriptor and latest release on mount
  useEffect(() => {
    checkOnMount();
  }, []);

  const club = isClubMobileApp();
  const product = "Club";
  const appName = club ? gt("{product} on the machine", { product }) : "Club";
  function requestUpdate() {
    const targetVersion = release?.targetVersion;
    if (busy || !release || !targetVersion || !canAutoUpdate) return;
    const supportsIdle = descriptor?.capabilities.serverSelfUpdateIdleRestart === true;
    Dialog.alert(
      gt("Update {label}?", { label }),
      club
        ? supportsIdle
          ? gt(
              "{product} {version} will download and be verified in the background. If the machine has no running tasks, it restarts to update right away; otherwise it waits for running tasks to finish and then restarts automatically, without interrupting them.",
              { product, version: targetVersion },
            )
          : gt(
              "{product} {version} will be installed. {product} on the machine restarts and reconnects automatically, and running tasks may be interrupted.",
              { product, version: targetVersion },
            )
        : gt(
            "Install {product} {version}. {product} restarts on that machine and reconnects. Running threads may be interrupted.",
            { product, version: targetVersion },
          ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: club ? gt("Upgrade") : gt("Update"),
          onPress: () => {
            setCheckErrorDismissed(true);
            setDeferredNotice(null);
            void update({
              environmentId,
              input: {
                targetVersion,
                ...(supportsIdle ? { restartPolicy: "when-idle" as const } : {}),
              },
              fromVersion: release.fromVersion,
            }).then((result) => {
              if (
                AsyncResult.isSuccess(result) &&
                "deferred" in result.value &&
                result.value.deferred === true
              ) {
                setDeferredNotice({
                  version: result.value.targetVersion,
                  activeCount: result.value.activeTaskCount ?? 0,
                });
              }
            });
          },
        },
      ],
    );
  }

  return (
    <SettingsSection title={appName}>
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">
          {release
            ? gt("Version {version}", { version: release.fromVersion })
            : club
              ? gt("Upgrade required", { $context: "outdated server status badge" })
              : gt("Update required")}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {state.status === "running"
            ? state.stage === "resuming"
              ? gt("Restarting and reconnecting…")
              : state.stage === "waiting-for-idle"
                ? gt("Waiting for active tasks before restarting…")
                : state.stage === "installing"
                  ? gt("Installing update…")
                  : gt("Downloading update…")
            : deferredNotice
              ? deferredNotice.activeCount > 0
                ? gt(
                    "{version} is downloaded. The machine has {count, plural, one {{count} running task} other {{count} running tasks}}; it restarts to upgrade after they finish.",
                    { version: deferredNotice.version, count: deferredNotice.activeCount },
                  )
                : gt("{version} is ready. Restarting to upgrade shortly.", {
                    version: deferredNotice.version,
                  })
              : release
                ? release.targetVersion
                  ? canAutoUpdate
                    ? gt("Version {version} is available.", { version: release.targetVersion })
                    : club
                      ? gt(
                          "This machine runs as a standalone command-line app and can't update remotely. Upgrade it to {version} manually on that machine, then restart.",
                          { version: release.targetVersion },
                        )
                      : gt(
                          "Update {product} on {label} manually to {version}; it cannot update itself.",
                          { product, label, version: release.targetVersion },
                        )
                  : gt("No newer version is available yet.")
                : gt("This app needs a newer version of {product} on this machine.", { product })}
        </Text>
        {error || state.status === "failed" ? (
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error ?? (state.status === "failed" ? serverUpdateFailureText(state, messages) : null)}
          </Text>
        ) : null}
      </View>
      <SettingsActionRow
        icon="arrow.clockwise"
        label={gt("Check for updates")}
        disabled={busy}
        loading={checking}
        onPress={check}
      />
      {release?.targetVersion && canAutoUpdate ? (
        <SettingsActionRow
          icon="arrow.up.circle"
          label={
            club
              ? state.status === "failed"
                ? gt("Retry upgrade")
                : gt("Upgrade to {version}", { version: release.targetVersion })
              : state.status === "failed"
                ? gt("Retry update")
                : gt("Update to {version}", { version: release.targetVersion })
          }
          disabled={busy}
          loading={state.status === "running"}
          onPress={requestUpdate}
        />
      ) : null}
    </SettingsSection>
  );
}
