import type {
  DeviceHostId,
  DeviceHostSummary,
  DeviceId,
  DevicePlatform,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef } from "react";

import { toastManager } from "~/components/ui/toast";
import { deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

export function useDevicePreviewCloseActions(input: {
  readonly threadRef: ScopedThreadRef;
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
  readonly platform: DevicePlatform;
  readonly hostKind: DeviceHostSummary["kind"] | undefined;
  readonly onClosed: () => void;
}) {
  const gt = useGT();
  const closeDevice = useAtomCommand(deviceEnvironment.close, { reportFailure: false });
  const shutdownDevice = useAtomCommand(deviceEnvironment.shutdown, { reportFailure: false });
  const actionPendingRef = useRef(false);

  const runAction = async (shutdown: boolean) => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    const isSimlock = input.hostKind === "simlock";
    try {
      // Simlock returns a leased simulator to the pool via `device.shutdown`, not `close({ shutdown: false })`.
      const result =
        shutdown || isSimlock
          ? await shutdownDevice({
              environmentId: input.threadRef.environmentId,
              input: {
                hostId: input.hostId,
                deviceId: input.deviceId,
                platform: input.platform,
              },
            })
          : await closeDevice({
              environmentId: input.threadRef.environmentId,
              input: {
                threadId: input.threadRef.threadId,
                hostId: input.hostId,
                deviceId: input.deviceId,
                shutdown: false,
              },
            });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: isSimlock
            ? gt("Could not return device to pool")
            : shutdown
              ? gt("Could not power off simulator")
              : gt("Could not end device session"),
          description: formatEnvironmentQueryError(result.cause),
        });
        return;
      }
      input.onClosed();
    } finally {
      actionPendingRef.current = false;
    }
  };

  return {
    endSession: () => void runAction(false),
    powerOff: () => void runAction(true),
  };
}
