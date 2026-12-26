import { describe, expect, it } from "vite-plus/test";

import { formatOtaDiagnosticLines, parseStartupCrashRecords } from "./crash-log-model";

const BUNDLE =
  "/Users/expo/workingdir/build/apps/mobile/ios/build/Build/Intermediates.noindex/ArchiveIntermediates/T3Code/BuildProductsPath/Release-iphoneos/main.jsbundle";
const FATAL = {
  timestamp: 1789277752000,
  level: "error",
  code: "JSRuntimeError",
  message: [
    "ErrorRecovery fatal exception: Fatal error: Time: 1789277752033.127930",
    "Domain: RCTErrorDomain",
    "Code: 0",
    "Description: Unhandled JS Exception: TypeError: Cannot read property 'defaultModelSelection' of null",
    "",
    "This error is located at:",
    `    at NewTaskFlowProvider (${BUNDLE}:590585:51)`,
    `    at NavigationProvider (${BUNDLE}:139067:3)`,
    "    at RNSSafeAreaView (<anonymous>)",
  ].join("\n"),
};

describe("parseStartupCrashRecords", () => {
  it("extracts the JS error and a compact component stack from a fatal entry", () => {
    const [record] = parseStartupCrashRecords([FATAL]);
    expect(record?.description).toBe(
      "TypeError: Cannot read property 'defaultModelSelection' of null",
    );
    expect(record?.frames).toEqual([
      "NewTaskFlowProvider (main.jsbundle:590585:51)",
      "NavigationProvider (main.jsbundle:139067:3)",
      "RNSSafeAreaView",
    ]);
    expect(record?.detail).toContain("Domain: RCTErrorDomain");
  });

  it("ignores update-check noise and orders crashes newest first", () => {
    const records = parseStartupCrashRecords([
      { timestamp: 1, level: "info", code: "NoUpdatesAvailable", message: "checked" },
      { ...FATAL, timestamp: 10 },
      { timestamp: 5, level: "error", code: "UpdateFailedToLoad", message: "nope" },
      { ...FATAL, timestamp: 20 },
    ]);
    expect(records.map((record) => record.timestamp)).toEqual([20, 10]);
  });
});

describe("formatOtaDiagnosticLines", () => {
  it("formats active OTA update metadata including runtimeVersion, updateId, and channel", () => {
    expect(
      formatOtaDiagnosticLines({
        isEnabled: true,
        runtimeVersion: "91aed473e513078c6417f6884931513485c6f66b",
        updateId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        isEmbeddedLaunch: false,
        channel: "production",
      }),
    ).toEqual([
      "OTA 更新 (expo-updates):",
      "  isEnabled: true",
      "  runtimeVersion: 91aed473e513078c6417f6884931513485c6f66b",
      "  updateId: a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "  isEmbeddedLaunch: false",
      "  channel: production",
    ]);
  });

  it("marks embedded launches clearly when running the bundled JS payload", () => {
    expect(
      formatOtaDiagnosticLines({
        isEnabled: true,
        runtimeVersion: "91aed473e513078c6417f6884931513485c6f66b",
        updateId: "11111111-2222-3333-4444-555555555555",
        isEmbeddedLaunch: true,
        channel: "production",
      }),
    ).toEqual([
      "OTA 更新 (expo-updates):",
      "  isEnabled: true",
      "  runtimeVersion: 91aed473e513078c6417f6884931513485c6f66b",
      "  updateId: embedded (11111111-2222-3333-4444-555555555555)",
      "  isEmbeddedLaunch: true",
      "  channel: production",
    ]);
  });

  it("handles disabled expo-updates with missing runtimeVersion and channel", () => {
    expect(
      formatOtaDiagnosticLines({
        isEnabled: false,
        runtimeVersion: null,
        updateId: null,
        isEmbeddedLaunch: true,
        channel: null,
      }),
    ).toEqual([
      "OTA 更新 (expo-updates):",
      "  isEnabled: false",
      "  runtimeVersion: none",
      "  updateId: embedded",
      "  isEmbeddedLaunch: true",
      "  channel: none",
    ]);
  });
});
