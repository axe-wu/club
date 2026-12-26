import {
  type DeviceHostSummary,
  DeviceId,
  type DeviceSummary,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import * as DeviceService from "../../../device/DeviceService.ts";
import { agentDeviceQuickStart, pickDevice, pngDimensions, resolveHostId } from "./handlers.ts";

const device = {
  hostId: "local",
  id: "ABCD-1234",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
  { id: "mini-1", label: "Mac mini" },
  { id: "mini-2", label: "Mac mini" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );

  it.effect("rejects an unknown or ambiguous host and lists the candidates", () =>
    Effect.gen(function* () {
      const unknown = yield* Effect.flip(resolveHostId(hosts, "studio"));
      expect(unknown.reason).toContain("This machine (local)");
      expect(unknown.reason).toContain("oliverMac (0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d)");
      const ambiguous = yield* Effect.flip(resolveHostId(hosts, "mac mini"));
      expect(ambiguous.reason).toContain("Mac mini (mini-1), Mac mini (mini-2)");
      expect(ambiguous.reason).not.toContain("oliverMac");
    }),
  );

  it("uses the absolute launcher in every quick-start command", () => {
    const text = agentDeviceQuickStart(
      device,
      ["--session", "thread-1", "--config", "/tmp/host.json"],
      "/tmp/t3 tools/agent-device",
    );
    expect(text).toContain(
      "'/tmp/t3 tools/agent-device' snapshot -i --session thread-1 --config /tmp/host.json",
    );
    expect(text).not.toContain("  agent-device ");
    expect(text).not.toContain("is on PATH");
  });

  it("shows a bound launcher's commands without flags and keeps device actions off simctl and ssh", () => {
    const command = "/state/device/targets/t3-a/agent-device";
    const text = agentDeviceQuickStart(device, [], command);
    const examples = text.split("\n").filter((line) => line.trimStart().startsWith(command));
    expect(examples).toContain(`  ${command} snapshot -i  # accessibility tree with @eN refs`);
    expect(examples.find((line) => line.includes(" screenshot "))).toContain("--pixel-density <n>");
    expect(agentDeviceQuickStart({ ...device, platform: "android" }, [], command)).not.toContain(
      "--pixel-density",
    );
    expect(examples.join("\n")).not.toMatch(/--(?:platform|udid|serial|config|session)\b/);
    expect(text).not.toContain("remain available");
    expect(text).toContain("Do not use simctl, idb, adb or ssh for those actions.");
    expect(text).toContain("If it is missing, call device_open again.");
  });

  it("opens the app before snapshots, CLI screenshots or input, looks with device_screenshot, and records the device screen", () => {
    const command = "/state/device/targets/t3-a/agent-device";
    const text = agentDeviceQuickStart(device, [], command);
    // device_open starts no agent-device session, and an iOS snapshot needs one with an app.
    expect(text).toContain(
      "Run open <bundle-or-package-id> (apps lists them) before snapshots, CLI screenshots or input; it starts the session they need. Use device_screenshot just to look.",
    );
    // App-scoped recording needs an app opened in the session; device scope does not.
    expect(text).toContain(
      `  ${command} record start --scope device /tmp/run.mp4  # then record stop`,
    );
  });

  it("reads PNG dimensions from the IHDR chunk", () => {
    const png = new Uint8Array(24);
    new DataView(png.buffer).setUint32(0, 0x89504e47);
    new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
    new DataView(png.buffer).setUint32(12, 0x49484452);
    new DataView(png.buffer).setUint32(16, 1179);
    new DataView(png.buffer).setUint32(20, 2556);
    expect(pngDimensions(png)).toEqual({ width: 1179, height: 2556 });
    expect(pngDimensions(new Uint8Array([1, 2, 3]))).toEqual({ width: 0, height: 0 });
  });

  it.effect("prefers phone form-factor by default and strictly respects explicit deviceId", () =>
    Effect.gen(function* () {
      const makeDevice = (
        id: string,
        name: string,
        overrides: Partial<DeviceSummary> = {},
      ): DeviceSummary => ({
        hostId: LOCAL_DEVICE_HOST_ID,
        id: DeviceId.make(id),
        platform: "ios",
        name,
        version: "iOS 26.5",
        booted: false,
        physical: false,
        ...overrides,
      });

      const pick = (
        devices: ReadonlyArray<DeviceSummary>,
        input: { deviceId?: DeviceId; platform?: "ios" | "android" } = {},
      ) =>
        pickDevice({ hosts, hostStatuses: {}, devices }, input).pipe(
          Effect.provideService(DeviceService.DeviceService, {
            locateDevice: ({ deviceId }: { readonly deviceId: DeviceId }) =>
              Effect.succeed(Option.fromUndefinedOr(devices.find((d) => d.id === deviceId))),
          } as unknown as DeviceService.DeviceService["Service"]),
        );

      const ipadBooted = makeDevice("ipad-1", "iPad Pro 13-inch (M5)", { booted: true });
      const ipadOff = makeDevice("ipad-2", "iPad Air (M3)");
      const iphoneOff = makeDevice("iphone-1", "iPhone 17 Pro");
      const customOff = makeDevice("custom-1", "Club-Wave2-Validation");
      const customBooted = makeDevice("custom-2", "Club-Wave2-Validation", { booted: true });

      // Default selection avoids falling onto a booted iPad when an iPhone is available.
      expect((yield* pick([ipadBooted, iphoneOff], { platform: "ios" })).id).toBe(iphoneOff.id);
      // Non-tablet custom-named simulator is preferred over an iPad.
      expect((yield* pick([ipadBooted, customOff], { platform: "ios" })).id).toBe(customOff.id);
      // A booted non-tablet simulator is kept over a shutdown iPhone.
      expect((yield* pick([iphoneOff, customBooted], { platform: "ios" })).id).toBe(
        customBooted.id,
      );
      // Among shutdown non-tablets, an explicit iPhone name wins over an ambiguous custom name.
      expect((yield* pick([customOff, iphoneOff], { platform: "ios" })).id).toBe(iphoneOff.id);
      // Falls back to tablets only when no non-tablet candidate exists, preferring booted.
      expect((yield* pick([ipadOff, ipadBooted], { platform: "ios" })).id).toBe(ipadBooted.id);
      // Android tablet names (including underscore-separated AVD names) also yield to phones.
      const androidTablet = makeDevice("tab-1", "Pixel_Tablet_API_35", {
        platform: "android",
        version: "Android 15",
        booted: true,
      });
      const androidPhone = makeDevice("pixel-1", "Pixel_9", {
        platform: "android",
        version: "Android 15",
      });
      expect((yield* pick([androidTablet, androidPhone], { platform: "android" })).id).toBe(
        androidPhone.id,
      );
      // Explicit deviceId strictly selects the requested iPad even when an iPhone is booted.
      const iphoneBooted = makeDevice("iphone-2", "iPhone 17 Pro", { booted: true });
      expect(
        (yield* pick([iphoneBooted, ipadOff], { deviceId: ipadOff.id, platform: "ios" })).id,
      ).toBe(ipadOff.id);

      // Pooled/cloud hosts (Simlock) keep booted-first reuse, while unleased catalogs still prefer phones over tablets.
      const pooledHosts: ReadonlyArray<DeviceHostSummary> = [
        ...hosts,
        {
          id: "simlock-1",
          label: "Simlock pool",
          kind: "simlock",
          platforms: [],
          hubInstalled: true,
          agentDeviceInstalled: true,
        },
      ];
      const pickWithHosts = (
        devices: ReadonlyArray<DeviceSummary>,
        input: { hostId?: string; deviceId?: string; platform?: "ios" | "android" },
      ) =>
        pickDevice({ hosts: pooledHosts, hostStatuses: {}, devices }, input).pipe(
          Effect.provideService(DeviceService.DeviceService, {
            locateDevice: () => Effect.succeedNone,
          } as unknown as DeviceService.DeviceService["Service"]),
        );
      const leasedIpad = makeDevice("lease-ipad", "iPad Pro 13-inch (M5)", {
        hostId: "simlock-1",
        booted: true,
      });
      const catalogIpad = makeDevice("simlock:ios:iPad Pro", "iPad Pro 13-inch (M5)", {
        hostId: "simlock-1",
        booted: false,
      });
      const catalogIphone = makeDevice("simlock:ios:iPhone 17 Pro", "iPhone 17 Pro", {
        hostId: "simlock-1",
        booted: false,
      });
      expect(
        (yield* pickWithHosts([leasedIpad, catalogIphone], {
          hostId: "simlock-1",
          platform: "ios",
        })).id,
      ).toBe(leasedIpad.id);
      expect(
        (yield* pickWithHosts([catalogIpad, catalogIphone], {
          hostId: "simlock-1",
          platform: "ios",
        })).id,
      ).toBe(catalogIphone.id);
    }),
  );
});
