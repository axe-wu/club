import { describe, expect, it, vi } from "vite-plus/test";

import { buildConnectDeviceRequestToastOptions } from "./ConnectDeviceApprovalCoordinator";

describe("buildConnectDeviceRequestToastOptions", () => {
  it("keeps direct approve and deny actions without a dead review navigation action", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const options = buildConnectDeviceRequestToastOptions({
      environmentLabel: "Work Mac",
      device: "Safari on iOS",
      verificationCode: "123-456",
      remainingMs: 30_000,
      onApprove,
      onDeny,
    });

    expect(options.timeout).toBe(30_000);
    expect(options.actionProps?.children).toBe("Approve");
    expect(options.data?.secondaryActionProps?.children).toBe("Deny");
    expect(options.data?.additionalActions).toBeUndefined();

    options.actionProps?.onClick?.({} as never);
    options.data?.secondaryActionProps?.onClick?.({} as never);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledTimes(1);
  });
});
