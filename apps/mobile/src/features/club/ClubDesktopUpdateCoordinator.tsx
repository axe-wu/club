import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { useEffect, useRef } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { useEnvironments } from "../../state/environments";
import { isClubMobileApp } from "./clubMode";

/** Prompts once per session when a saved computer requires an upgrade due to protocol incompatibility. */
export function ClubDesktopUpdateCoordinator() {
  const { environments } = useEnvironments();
  const seenKeysRef = useRef<Map<EnvironmentId, string>>(new Map());
  const club = isClubMobileApp();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- presents a one-time modal prompt per session when an environment becomes incompatible
  useEffect(() => {
    if (!club) return;

    const incompatible = environments
      .map((environment) => {
        const isIncompatible =
          environment.entry.serverUpdateRequired === true ||
          (environment.connection.phase === "unsupported" &&
            Boolean(environment.entry.unsupportedReason));
        if (!isIncompatible) return null;
        const reasonKey =
          environment.entry.unsupportedReason?.trim() ||
          environment.connection.error?.trim() ||
          "protocol";
        return {
          environmentId: environment.environmentId,
          label: environment.label,
          reasonKey,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const activeIds = new Set(incompatible.map((item) => item.environmentId));
    for (const existingId of seenKeysRef.current.keys()) {
      if (!activeIds.has(existingId)) {
        seenKeysRef.current.delete(existingId);
      }
    }

    const nextPrompt = incompatible.find(
      (item) => seenKeysRef.current.get(item.environmentId) !== item.reasonKey,
    );
    if (!nextPrompt) return;

    seenKeysRef.current.set(nextPrompt.environmentId, nextPrompt.reasonKey);
    Dialog.alert(
      m(msg("Machine needs an upgrade")),
      m(
        msg(
          "The Club version on {machine} is incompatible with this phone's protocol. Upgrade Club on that machine to reconnect.",
          { machine: nextPrompt.label },
        ),
      ),
      [
        { text: m(msg("Later")), style: "cancel" },
        {
          text: m(msg("Upgrade", { $context: "alert button that opens the machine upgrade flow" })),
          onPress: () => {
            if (rootNavigationRef.isReady()) {
              rootNavigationRef.navigate("SettingsEnvironmentDetail", {
                environmentId: nextPrompt.environmentId,
              });
            }
          },
        },
      ],
    );
  }, [club, environments]);

  return null;
}
