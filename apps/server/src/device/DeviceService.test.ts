import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  DeviceBootError,
  DeviceError,
  DeviceHostId,
  DeviceId,
  DeviceOperationError,
  EventId,
  LOCAL_DEVICE_HOST_ID,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type DeviceSummary,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadShell,
  type ServerSettings as Settings,
  type SshDeviceHostConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { SshCommandError } from "@t3tools/ssh/errors";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import {
  makeAndroidFallbackBootCoordinator,
  makeDeviceHubOperations,
} from "./DeviceHubOperations.ts";
import { NodeRuntimeUnavailableError } from "@t3tools/shared/nodeRuntime";

import * as DeviceAutoShutdown from "./DeviceAutoShutdown.ts";
import * as DeviceService from "./DeviceService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import { agentDeviceSession, releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import { ensureDeviceHub } from "./DeviceToolchain.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeBootError = Schema.decodeUnknownSync(Schema.fromJsonString(DeviceBootError));
const encodeBootError = Schema.encodeSync(Schema.fromJsonString(DeviceBootError));

const pngChunk = (type: string, length: number) => {
  const chunk = new Uint8Array(12 + length);
  new DataView(chunk.buffer).setUint32(0, length);
  chunk.set(new TextEncoder().encode(type), 4);
  return chunk;
};
const minimalPng = Uint8Array.from([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...pngChunk("IHDR", 13),
  ...pngChunk("IEND", 0),
]);

it.effect.each([400, 500])(
  "retries a hub-rejected (%s) screenshot with simctl only on iOS 26 and older",
  (status) =>
    Effect.gen(function* () {
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("private hub output", { status })),
          ),
        ),
        run: () => Effect.succeed({ code: 0, stdout: "iVBORw==", stderr: "" }),
        platformAvailable: () => Effect.succeed(false),
      });
      const screenshot = (version: string) =>
        operations
          .screenshot({
            id: "phone",
            name: "Phone",
            version,
            platform: "ios",
            booted: true,
            physical: false,
          })
          .pipe(Effect.result);
      expect(yield* screenshot("iOS 27.0")).toMatchObject({
        failure: { _tag: "DeviceOperationError", reason: "hub_rejected" },
      });
      expect(yield* screenshot("iOS 26.3")).toMatchObject({
        success: new Uint8Array([137, 80, 78, 71]),
      });
    }),
);

it.effect("lists adb-attached physical devices when the hub cannot run avdmanager", () =>
  Effect.gen(function* () {
    // expo-device-hub returns no Android devices at all once `avdmanager list avd` fails.
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              simulators: [],
              emulators: [],
              errors: [
                {
                  id: "avd",
                  message: "[android-utils] Failed to run `avdmanager list avd`:",
                  error:
                    "Error: Command failed: avdmanager list avd\nThe operation couldn’t be completed. Unable to locate a Java Runtime.",
                },
              ],
            }),
          ),
        ),
      ),
      run: (command, args) =>
        Effect.succeed(
          command === "adb" && args.includes("devices")
            ? {
                code: 0,
                stdout:
                  "List of devices attached\nR52T10ABCDE            device usb:1-1 product:gts9wifi model:SM_X710 device:gts9wifi transport_id:1\n\n",
                stderr: "",
              }
            : command === "adb" && args.includes("getprop")
              ? {
                  code: 0,
                  stdout:
                    "[ro.product.manufacturer]: [samsung]\n[ro.product.model]: [SM-X710]\n[ro.build.version.release]: [15]\n",
                  stderr: "",
                }
              : { code: 0, stdout: "", stderr: "" },
        ),
      platformAvailable: (platform) => Effect.succeed(platform === "android"),
    });
    const listed = yield* operations.list;
    expect(listed.devices).toContainEqual(
      expect.objectContaining({
        id: "R52T10ABCDE",
        platform: "android",
        booted: true,
        physical: true,
      }),
    );
  }),
);

it.effect(
  "suppresses avdmanager noise in android-cli-only mode, skips stale AVDs, and enriches versions",
  () =>
    Effect.gen(function* () {
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                simulators: [],
                emulators: [],
                errors: [
                  {
                    message: "[android-utils] Failed to run `avdmanager list avd`:",
                    error: "Error: spawn avdmanager ENOENT",
                  },
                ],
              }),
            ),
          ),
        ),
        run: (command, args) =>
          Effect.succeed(
            command === "adb" && args.includes("devices")
              ? { code: 0, stdout: "List of devices attached\n\n", stderr: "" }
              : command === "emulator" && args.includes("-list-avds")
                ? { code: 0, stdout: "medium_phone\nstale_avd\n", stderr: "" }
                : { code: 0, stdout: "", stderr: "" },
          ),
        platformAvailable: (platform) => Effect.succeed(platform === "android"),
        androidAvdmanagerAvailable: Effect.succeed(false),
        inspectLocalAndroidAvds: Effect.succeed({
          valid: new Map([["medium_phone", { version: "Android 16.0" }]]),
          invalid: new Set(["stale_avd"]),
        }),
      });
      const listed = yield* operations.list;
      expect(listed.detail).toBeUndefined();
      expect(listed.androidDiscoveryIncomplete).toBe(false);
      expect(listed.devices).toEqual([
        {
          id: "medium_phone",
          name: "medium_phone",
          platform: "android",
          version: "Android 16.0",
          booted: false,
          physical: false,
        },
      ]);
    }),
);

it.effect(
  "falls back to direct emulator boot when hub port allocation fails on missing avdmanager or stale AVD config.ini",
  () =>
    Effect.gen(function* () {
      for (const hubError of [
        {
          message: "[android-utils] Failed to run `avdmanager list avd`:",
          error: "Error: spawn avdmanager ENOENT",
        },
        {
          message:
            "[android-utils] Failed to read config.ini for /Users/test/.android/avd/stale.avd:",
          error: "Error: ENOENT: no such file or directory",
        },
      ]) {
        let spawnedArgs: ReadonlyArray<string> | null = null;
        const operations = makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          nodePath: "/fake/node",
          http: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ok: false,
                  error: "Failed to allocate an emulator port for medium_phone",
                  errors: [hubError],
                }),
              ),
            ),
          ),
          run: (command, args) => {
            if (command === "adb" && args[0] === "devices") {
              return Effect.succeed({
                code: 0,
                stdout: spawnedArgs
                  ? "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n"
                  : "List of devices attached\nemulator-5554\tdevice\n",
                stderr: "",
              });
            }
            if (command === "adb" && args.includes("avd")) {
              const targetSerial = args[1];
              return Effect.succeed({
                code: 0,
                stdout:
                  targetSerial === "emulator-5556" ? "medium_phone\nOK\n" : "other_phone\nOK\n",
                stderr: "",
              });
            }
            if (command === "/fake/node" && args[0] === "-e") {
              spawnedArgs = args.slice(2);
              return Effect.succeed({ code: 0, stdout: '{"pid":4242}\n', stderr: "" });
            }
            return Effect.succeed({ code: 0, stdout: "", stderr: "" });
          },
          platformAvailable: (platform) => Effect.succeed(platform === "android"),
        });

        const serial = yield* operations.boot({
          id: "medium_phone",
          name: "medium_phone",
          platform: "android",
          version: "Android 16.0",
          booted: false,
          physical: false,
        });
        expect(spawnedArgs).toEqual(["medium_phone", "5556"]);
        expect(serial).toBe("emulator-5556");
      }
    }),
);

it.effect(
  "serializes concurrent fallback port allocation, verifies AVD identity, bounds timeout by clock, and reaps interrupted boots",
  () =>
    Effect.gen(function* () {
      // 1. Two concurrent fallback boots across separate DeviceOperations instances on the same host
      // must receive distinct ports and wait until `emu avd name` confirms the target AVD name.
      const online = new Map<string, string>();
      const spawnedByAvd = new Map<string, string>();
      const transientAvdLookupFailures = new Set<string>(["emulator-5554", "emulator-5556"]);
      const avdLookups = new Map<string, number>();
      const bothSpawned = yield* Deferred.make<void>();
      const hostCoordinator = makeAndroidFallbackBootCoordinator();
      const makeConcurrentOps = () =>
        makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          nodePath: "/fake/node",
          fallbackBootCoordinator: hostCoordinator,
          http: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ok: false,
                  error: "Failed to allocate an emulator port",
                  errors: [
                    {
                      message: "[android-utils] Failed to run `avdmanager list avd`:",
                      error: "Error: spawn avdmanager ENOENT",
                    },
                  ],
                }),
              ),
            ),
          ),
          run: (command, args) =>
            Effect.gen(function* () {
              if (command === "adb" && args[0] === "devices") {
                const lines = [...online.keys()].map((serial) => `${serial}\tdevice`).join("\n");
                return { code: 0, stdout: `List of devices attached\n${lines}\n`, stderr: "" };
              }
              if (command === "adb" && args.includes("avd")) {
                const serial = args[1]!;
                avdLookups.set(serial, (avdLookups.get(serial) ?? 0) + 1);
                if (transientAvdLookupFailures.delete(serial)) {
                  return { code: 1, stdout: "", stderr: "error: device still initializing" };
                }
                return { code: 0, stdout: `${online.get(serial) ?? ""}\nOK\n`, stderr: "" };
              }
              if (command === "/fake/node" && args[0] === "-e") {
                const [avdName, port] = args.slice(2);
                if (avdName && port) {
                  spawnedByAvd.set(avdName, port);
                  if (spawnedByAvd.size === 2) {
                    for (const [name, p] of spawnedByAvd) online.set(`emulator-${p}`, name);
                    yield* Deferred.succeed(bothSpawned, undefined);
                  }
                  return { code: 0, stdout: `{"pid":${port}}\n`, stderr: "" };
                }
              }
              return { code: 0, stdout: "", stderr: "" };
            }),
          platformAvailable: (platform) => Effect.succeed(platform === "android"),
        });

      const bootA = yield* Effect.forkChild(
        makeConcurrentOps().boot({
          id: "medium_phone",
          name: "medium_phone",
          platform: "android",
          version: "Android 16.0",
          booted: false,
          physical: false,
        }),
      );
      const bootB = yield* Effect.forkChild(
        makeConcurrentOps().boot({
          id: "other_phone",
          name: "other_phone",
          platform: "android",
          version: "Android 16.0",
          booted: false,
          physical: false,
        }),
      );
      yield* Deferred.await(bothSpawned);
      yield* TestClock.adjust("2 seconds");
      const [serialA, serialB] = yield* Effect.all([Fiber.join(bootA), Fiber.join(bootB)]);
      expect(new Set([serialA, serialB]).size).toBe(2);
      expect(online.get(serialA)).toBe("medium_phone");
      expect(online.get(serialB)).toBe("other_phone");
      expect(avdLookups.get(serialA)).toBeGreaterThanOrEqual(2);
      expect(avdLookups.get(serialB)).toBeGreaterThanOrEqual(2);

      // 2. Slow polling enforces the real 3-minute deadline via Clock and reaps unclaimed PIDs on timeout/cancel.
      const killedPids: Array<number> = [];
      const spawned = yield* Deferred.make<void>();
      const slowOps = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        nodePath: "/fake/node",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                error: "Failed to allocate an emulator port",
                errors: [
                  {
                    message: "[android-utils] Failed to run `avdmanager list avd`:",
                    error: "Error: spawn avdmanager ENOENT",
                  },
                ],
              }),
            ),
          ),
        ),
        run: (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args[0] === "devices") {
              yield* Effect.sleep("1 second");
              return { code: 0, stdout: "List of devices attached\n", stderr: "" };
            }
            if (command === "/fake/node" && args[0] === "-e") {
              const script = args[1] ?? "";
              if (script.includes("SIGTERM")) {
                const match = /process\.kill\((\d+)/.exec(script);
                if (match) killedPids.push(Number(match[1]));
                return { code: 0, stdout: "", stderr: "" };
              }
              if (args.length >= 4) {
                yield* Deferred.succeed(spawned, undefined);
                return { code: 0, stdout: '{"pid":9911}\n', stderr: "" };
              }
            }
            return { code: 0, stdout: "", stderr: "" };
          }),
        platformAvailable: (platform) => Effect.succeed(platform === "android"),
      });

      const interruptedFiber = yield* Effect.forkChild(
        slowOps.boot({
          id: "medium_phone",
          name: "medium_phone",
          platform: "android",
          version: "Android 16.0",
          booted: false,
          physical: false,
        }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(spawned);
      yield* Fiber.interrupt(interruptedFiber);
      expect(killedPids).toEqual([9911]);

      // Verify timeout triggers at 180s elapsed rather than 360 * (1s + 0.5s) = 540s+.
      killedPids.length = 0;
      const startMs = yield* Clock.currentTimeMillis;
      const timeoutFiber = yield* Effect.forkChild(
        slowOps
          .boot({
            id: "medium_phone",
            name: "medium_phone",
            platform: "android",
            version: "Android 16.0",
            booted: false,
            physical: false,
          })
          .pipe(Effect.flip),
      );
      yield* TestClock.adjust("185 seconds");
      const timeoutErr = yield* Fiber.join(timeoutFiber);
      const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
      expect(timeoutErr._tag).toBe("DeviceBootError");
      if (timeoutErr._tag === "DeviceBootError") expect(timeoutErr.reason).toBe("timeout");
      expect(elapsedMs).toBeLessThanOrEqual(190_000);
      expect(killedPids).toEqual([9911]);
    }),
);

it.effect(
  "refreshes devices from empty to newly created AVD and skips queued creation after disable",
  () =>
    Effect.gen(function* () {
      const unsupported = yield* fixture();
      yield* unsupported.service.configure({ enabled: true });
      const err = yield* unsupported.service
        .createVirtualDevice({ platform: "android" })
        .pipe(Effect.flip);
      expect(err._tag).toBe("DeviceActionUnavailableError");

      const created: Array<string> = [];
      let avdsStdout = "";
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      let callCount = 0;
      const supported = yield* fixture(undefined, undefined, false, undefined, false, undefined, {
        listAvds: () => avdsStdout,
        createVirtualDevice: ({ profile }) =>
          Effect.gen(function* () {
            callCount += 1;
            if (callCount === 1) {
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(releaseFirst);
            }
            created.push(profile);
            avdsStdout = `${profile}\n`;
          }),
      });

      const initial = yield* supported.service.configure({ enabled: true });
      expect(initial.devices.filter((device) => device.platform === "android")).toEqual([]);

      // Queue two creates concurrently; disable device support while the first is in flight.
      const first = yield* Effect.forkChild(
        supported.service.createVirtualDevice({ platform: "android", profile: "medium_phone" }),
      );
      yield* Deferred.await(firstStarted);
      const second = yield* Effect.forkChild(
        supported.service
          .createVirtualDevice({ platform: "android", profile: "medium_phone" })
          .pipe(Effect.result),
      );
      yield* supported.service.configure({ enabled: false });
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      const secondOutcome = yield* Fiber.join(second);
      expect(secondOutcome._tag).toBe("Failure");
      expect(created).toEqual(["medium_phone"]);

      // Re-enable and verify the refreshed list surfaces the newly created AVD.
      const reEnabled = yield* supported.service.configure({ enabled: true });
      expect(reEnabled.devices.map((device) => device.name)).toContain("medium_phone");

      // Concurrent creates while device support stays enabled only run the creator once.
      const deduped: Array<string> = [];
      let dedupAvds = "";
      const dedupFirstStarted = yield* Deferred.make<void>();
      const dedupRelease = yield* Deferred.make<void>();
      const keepEnabled = yield* fixture(undefined, undefined, false, undefined, false, undefined, {
        listAvds: () => dedupAvds,
        createVirtualDevice: ({ profile }) =>
          Effect.gen(function* () {
            if (deduped.length === 0) {
              yield* Deferred.succeed(dedupFirstStarted, undefined);
              yield* Deferred.await(dedupRelease);
            }
            deduped.push(profile);
            dedupAvds = `${profile}\n`;
          }),
      });
      yield* keepEnabled.service.configure({ enabled: true });
      const req1 = yield* Effect.forkChild(
        keepEnabled.service.createVirtualDevice({ platform: "android", profile: "medium_phone" }),
      );
      yield* Deferred.await(dedupFirstStarted);
      const req2 = yield* Effect.forkChild(
        keepEnabled.service.createVirtualDevice({ platform: "android", profile: "medium_phone" }),
      );
      yield* Deferred.succeed(dedupRelease, undefined);
      const [res1, res2] = yield* Effect.all([Fiber.join(req1), Fiber.join(req2)]);
      expect(deduped).toEqual(["medium_phone"]);
      expect(res1.devices.map((device) => device.name)).toContain("medium_phone");
      expect(res2.devices.map((device) => device.name)).toContain("medium_phone");
    }),
);

it.effect("recovers from stale empty AVD config.ini ENOENT without warning noise", () =>
  Effect.gen(function* () {
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              simulators: [],
              emulators: [],
              errors: [
                {
                  message:
                    "[android-utils] Failed to read config.ini for /Users/test/.android/avd/stale.avd:",
                  error:
                    "Error: ENOENT: no such file or directory, open '/Users/test/.android/avd/stale.avd/config.ini'",
                },
              ],
            }),
          ),
        ),
      ),
      run: (command, args) =>
        Effect.succeed(
          command === "adb" && args.includes("devices")
            ? { code: 0, stdout: "List of devices attached\n\n", stderr: "" }
            : command === "emulator" && args.includes("-list-avds")
              ? { code: 0, stdout: "stale\nmedium_phone\n", stderr: "" }
              : { code: 0, stdout: "", stderr: "" },
        ),
      platformAvailable: (platform) => Effect.succeed(platform === "android"),
      inspectLocalAndroidAvds: Effect.succeed({
        valid: new Map([["medium_phone", { version: "Android 16.0" }]]),
        invalid: new Set(["stale"]),
      }),
    });
    const listed = yield* operations.list;
    expect(listed.detail).toBeUndefined();
    expect(listed.devices).toEqual([
      {
        id: "medium_phone",
        name: "medium_phone",
        platform: "android",
        version: "Android 16.0",
        booted: false,
        physical: false,
      },
    ]);
  }),
);

it.effect(
  "supplements never-booted available iOS simulators from simctl without duplicating hub devices",
  () =>
    Effect.gen(function* () {
      const existingId = "FE6A8D81-98D5-4CFE-B253-EAABCD4C26E5";
      const createdId = "5EDBC8AD-A000-4821-B4B0-5DA20E708D3A";
      const duoId = "E0429E84-D551-4A95-81AD-CE948AFC7D97";
      const simctlCalls: Array<ReadonlyArray<string>> = [];
      const makeOps = (
        hubErrors: Array<{ message: string; error?: string }> = [],
        hubSims = [
          {
            id: existingId,
            name: "iPhone 17 Pro",
            version: "iOS 26.5",
            platform: "ios" as const,
            booted: false,
            physical: false,
          },
        ],
      ) =>
        makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  simulators: hubSims,
                  emulators: [],
                  errors: hubErrors,
                }),
              ),
            ),
          ),
          run: (command, args) => {
            if (command === "xcrun") simctlCalls.push(args);
            return Effect.succeed(
              command === "xcrun"
                ? {
                    code: 0,
                    stdout: JSON.stringify({
                      devices: {
                        "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                          {
                            udid: createdId,
                            name: "Club-Wave2-Validation",
                            state: "Shutdown",
                            isAvailable: true,
                            deviceTypeIdentifier:
                              "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
                          },
                          {
                            udid: existingId,
                            name: "iPhone 17 Pro",
                            state: "Shutdown",
                            isAvailable: true,
                            deviceTypeIdentifier:
                              "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
                          },
                          {
                            udid: "UNAVAILABLE-SIM",
                            name: "Old iPhone",
                            state: "Shutdown",
                            isAvailable: false,
                          },
                        ],
                        "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [
                          {
                            udid: duoId,
                            name: "iPhone Duo",
                            state: "Shutdown",
                            isAvailable: true,
                          },
                        ],
                        "com.apple.CoreSimulator.SimRuntime.watchOS-11-4": [
                          {
                            udid: "WATCH-1",
                            name: "Apple Watch Series 10",
                            state: "Shutdown",
                            isAvailable: true,
                          },
                        ],
                      },
                    }),
                    stderr: "",
                  }
                : { code: 0, stdout: "", stderr: "" },
            );
          },
          platformAvailable: (platform) => Effect.succeed(platform === "ios"),
        });

      const listed = yield* makeOps().list;
      expect(simctlCalls).toEqual([["simctl", "list", "devices", "available", "--json"]]);
      expect(listed.devices).toEqual([
        {
          id: existingId,
          name: "iPhone 17 Pro",
          version: "iOS 26.5",
          platform: "ios",
          booted: false,
          physical: false,
        },
        {
          id: createdId,
          name: "Club-Wave2-Validation",
          version: "iOS 26.5",
          platform: "ios",
          booted: false,
          physical: false,
        },
        {
          id: duoId,
          name: "iPhone Duo",
          version: "iOS 27.1",
          platform: "ios",
          booted: false,
          physical: false,
        },
      ]);

      // When the hub already reports a simctl listing failure, keep incompletePlatforms without running simctl again.
      simctlCalls.length = 0;
      const failed = yield* makeOps(
        [{ message: "[apple-utils] Failed to run `xcrun simctl list devices --json`:" }],
        [],
      ).list;
      expect(simctlCalls).toEqual([]);
      expect(failed.incompletePlatforms).toEqual(["ios"]);

      // When simctl supplement times out or returns truncated JSON, report diagnostics, keep hub devices usable,
      // and mark iOS incomplete only when the hub itself listed no simulators.
      let hubSimulators: Array<{
        id: string;
        name: string;
        version: string;
        platform: "ios";
        booted: boolean;
        physical: boolean;
      }> = [];
      let simctlReply = { code: 124, stdout: "", stderr: "timed out" };
      const flakyOps = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ simulators: hubSimulators, emulators: [], errors: [] }),
            ),
          ),
        ),
        run: (command) =>
          Effect.succeed(command === "xcrun" ? simctlReply : { code: 0, stdout: "", stderr: "" }),
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
      });

      const timedOut = yield* flakyOps.list;
      expect(timedOut.devices).toEqual([]);
      expect(timedOut.detail).toContain("exit code 124");
      expect(timedOut.incompletePlatforms).toEqual(["ios"]);

      hubSimulators = [
        {
          id: existingId,
          name: "iPhone 17 Pro",
          version: "iOS 26.5",
          platform: "ios",
          booted: true,
          physical: false,
        },
      ];
      simctlReply = { code: 0, stdout: '{"devices": {', stderr: "" };
      const truncated = yield* flakyOps.list;
      expect(truncated.devices.map((device) => [device.id, device.booted])).toEqual([
        [existingId, true],
      ]);
      expect(truncated.detail).toContain("Could not parse iOS simulators");
      expect(truncated.incompletePlatforms).toBeUndefined();
    }),
);

const fixture = Effect.fn("fixture")(function* (
  onBoot: Effect.Effect<void> = Effect.void,
  bootError?: string | { error?: string; errors?: Array<{ message: string; error?: string }> },
  failListAfterShutdown = false,
  runtimeFailure?:
    | NodeRuntimeUnavailableError
    | DeviceHost.DeviceHostError
    | DeviceHost.AgentDeviceStartError,
  inspectError = false,
  installTool?: Parameters<typeof DeviceService.makeWithHosts>[3],
  options: {
    readonly endsDevices?: boolean;
    readonly routesStreams?: boolean;
    readonly onClose?: Effect.Effect<"ok" | "missing" | "reject" | "http_error" | "malformed">;
    readonly onPlatformAvailability?: Effect.Effect<void>;
    readonly onShutdown?: Effect.Effect<void>;
    readonly onAttach?: Effect.Effect<void>;
    readonly listAvds?: () => string;
    readonly createVirtualDevice?: DeviceHost.DeviceHost["Service"]["createVirtualDevice"];
  } = {},
) {
  const settings = yield* Ref.make(DEFAULT_SERVER_SETTINGS);
  const starts: string[] = [];
  const agentStarts: string[] = [];
  const agentStops: string[] = [];
  const requests: string[] = [];
  const closedSessions: unknown[] = [];
  const devices: Array<Omit<DeviceSummary, "hostId">> = [];
  const discoveryErrors = yield* Ref.make<Array<{ message: string; error?: string }>>([]);
  const androidAvailable = yield* Ref.make(true);
  const iosAvailable = yield* Ref.make(true);
  const encoderResult = yield* Ref.make({ code: 0, stdout: " V....D libx264", stderr: "" });
  const screenshotBody = yield* Ref.make(minimalPng);
  const listing = { hangs: false, requested: yield* Deferred.make<void>() };
  let booted = false;
  let shutDown = false;
  const connection = { online: true, kind: "local" as "local" | "ssh", failShutdown: false };
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (request.url === "http://agent.test/rpc") {
        if (request.body._tag !== "Uint8Array") throw new Error("Missing close body");
        const body = decodeJson(new TextDecoder().decode(request.body.body));
        closedSessions.push(body);
        expect(request.headers.authorization).toBe("Bearer test");
        const outcome = yield* options.onClose ?? Effect.succeed("ok");
        return HttpClientResponse.fromWeb(
          request,
          outcome === "missing"
            ? Response.json(
                {
                  error: {
                    code: -32000,
                    message: "No active session",
                    data: { code: "SESSION_NOT_FOUND" },
                  },
                },
                { status: 404 },
              )
            : outcome === "http_error"
              ? new Response("Offline", { status: 503 })
              : outcome === "malformed"
                ? new Response("not JSON")
                : Response.json(
                    outcome === "ok"
                      ? { result: { ok: true } }
                      : { error: { code: -32000, message: "offline" } },
                  ),
        );
      }
      if (request.url.includes("/api/screenshot")) {
        return HttpClientResponse.fromWeb(request, new Response(yield* Ref.get(screenshotBody)));
      }
      if (request.url.endsWith("/shutdown")) {
        if (options.onShutdown) yield* options.onShutdown;
        if (connection.failShutdown)
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false }));
        const body =
          request.body._tag === "Uint8Array"
            ? (decodeJson(new TextDecoder().decode(request.body.body)) as {
                readonly udid?: string;
                readonly id?: string;
              })
            : undefined;
        const targetId = body?.udid ?? body?.id;
        if (targetId) {
          for (let i = 0; i < devices.length; i++) {
            if (devices[i]!.id === targetId) {
              devices[i] = { ...devices[i]!, booted: false };
            }
          }
        }
        shutDown = true;
        booted = false;
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (shutDown && failListAfterShutdown) {
        return HttpClientResponse.fromWeb(request, new Response("Discovery busy", { status: 503 }));
      }
      if (request.url.endsWith("/boot")) {
        yield* onBoot;
        const body =
          request.body._tag === "Uint8Array"
            ? (decodeJson(new TextDecoder().decode(request.body.body)) as {
                readonly udid?: string;
                readonly id?: string;
              })
            : undefined;
        const targetId = body?.udid ?? body?.id;
        let matchedDevice = false;
        if (targetId) {
          for (let i = 0; i < devices.length; i++) {
            if (devices[i]!.id === targetId) {
              devices[i] = { ...devices[i]!, booted: true };
              matchedDevice = true;
            }
          }
        }
        if (!matchedDevice) booted = true;
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            bootError
              ? { ok: false, ...(typeof bootError === "string" ? { error: bootError } : bootError) }
              : { ok: true, serial: matchedDevice ? targetId : "emulator-5554" },
          ),
        );
      }
      if (request.url.endsWith("/grid/api/start")) {
        if (options.onAttach) yield* options.onAttach;
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (listing.hangs) {
        return yield* Deferred.succeed(listing.requested, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          errors: yield* Ref.get(discoveryErrors),
          simulators: devices.filter((device) => device.platform === "ios"),
          emulators: [
            ...devices.filter((device) => device.platform === "android"),
            ...(booted
              ? [
                  {
                    id: "emulator-5554",
                    name: "Pixel_API_35",
                    platform: "android",
                    version: "Android 15",
                    booted: true,
                    physical: false,
                  },
                ]
              : []),
          ],
        }),
      );
    }),
  );
  const run = (command: string) =>
    command === "emulator"
      ? Effect.succeed({
          code: 0,
          stdout: options.listAvds ? options.listAvds() : "Pixel_API_35\n",
          stderr: "",
        })
      : command === "xcrun"
        ? Effect.succeed({ code: 0, stdout: '{"devices":{}}', stderr: "" })
        : Ref.get(encoderResult);
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://device.test" },
    devices: {
      ...makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http,
        run,
        platformAvailable: (platform) =>
          Ref.get(platform === "ios" ? iosAvailable : androidAvailable),
      }),
      ...(options.endsDevices ? { endsDevices: true } : {}),
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run,
    ...(options.routesStreams ? { upstream: () => Effect.succeed(null) } : {}),
  };
  const supervisionRef = yield* Ref.make<DeviceHost.DeviceHostSupervision | null>(null);
  const host: DeviceHost.DeviceHost["Service"] = {
    ...(inspectError
      ? {
          inspect: Effect.fail(
            new DeviceHost.DeviceHostError({
              hostId: LOCAL_DEVICE_HOST_ID,
              step: "probe",
              cause: new Error("offline"),
            }),
          ),
        }
      : {}),
    id: LOCAL_DEVICE_HOST_ID,
    label: "This machine",
    ...(options.createVirtualDevice ? { createVirtualDevice: options.createVirtualDevice } : {}),
    summary: Effect.sync(() => ({
      id: LOCAL_DEVICE_HOST_ID,
      kind: connection.kind,
      label: "Test server",
      platforms: [
        { platform: "android", available: true },
        { platform: "ios", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: false,
    })),
    platformAvailability: (platform) =>
      (options.onPlatformAvailability ?? Effect.void).pipe(
        Effect.as({ platform, available: true }),
      ),
    ensureReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure && runtimeFailure._tag !== "AgentDeviceStartError")
          return yield* runtimeFailure;
        starts.push("start");
        yield* onPhase("installing", "Updating device hub from 0.9.0 to 0.10.1…");
        return ready;
      }),
    ensureAgentReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure) return yield* runtimeFailure;
        agentStarts.push("start");
        yield* onPhase("starting");
        return {
          ...ready,
          agentDevice: { baseUrl: "http://agent.test", token: "test", entryPath: "/agent" },
        };
      }),
    current: Effect.sync(() =>
      connection.online
        ? {
            ...ready,
            ...(agentStarts.length > agentStops.length
              ? {
                  releaseAgentSession: releaseAgentDeviceSession(http, {
                    baseUrl: "http://agent.test",
                    token: "test",
                  }),
                }
              : {}),
          }
        : null,
    ),
    setSupervision: (supervision) => Ref.set(supervisionRef, supervision),
    stopAgent: Effect.sync(() => {
      agentStops.push("stop");
    }),
    stop: Effect.sync(() => {
      starts.push("stop");
    }),
  };
  const service = yield* DeviceService.makeWithHosts(
    new Map([[host.id, host]]),
    undefined,
    () => Effect.succeed("/host.json"),
    installTool,
  ).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.provideService(DeviceHost.DeviceHost, host),
    Effect.provideService(
      ServerSettings.ServerSettingsService,
      ServerSettings.ServerSettingsService.of({
        updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
        withSettingsSnapshot: (use) => Effect.flatMap(Ref.get(settings), use),
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(settings),
        updateSettings: (patch) =>
          Ref.updateAndGet(settings, (current) => ({
            ...current,
            enableDeviceSupport: patch.enableDeviceSupport ?? current.enableDeviceSupport,
            enableAgentDeviceAccess:
              patch.enableAgentDeviceAccess ?? current.enableAgentDeviceAccess,
            deviceOnboardingCompleted:
              patch.deviceOnboardingCompleted ?? current.deviceOnboardingCompleted,
          })),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.succeed(Stream.empty),
      }),
    ),
  );
  // The host ending a device on its own, as Expo does at a session's limits.
  const endDevice = () => {
    booted = false;
  };
  return {
    service,
    host,
    starts,
    agentStarts,
    agentStops,
    requests,
    settings,
    closedSessions,
    connection,
    devices,
    encoderResult,
    screenshotBody,
    discoveryErrors,
    androidAvailable,
    iosAvailable,
    listing,
    endDevice,
    supervisionRef,
  };
});

describe("device setup consent", () => {
  it.effect("exposes daemon startup diagnostics through agent readiness and host status", () =>
    Effect.gen(function* () {
      const startupError = new DeviceHost.AgentDeviceStartError({
        hostId: LOCAL_DEVICE_HOST_ID,
        stateDir: "/test/device/agent-device",
        exitCode: 1,
        reason: "daemon_lock_not_directory",
        cause: { stdout: "private startup diagnostics", code: 1 },
      });
      const { service, settings } = yield* fixture(Effect.void, undefined, false, startupError);
      yield* Ref.update(settings, (current) => ({
        ...current,
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
      }));
      const error = yield* service.agentReadinessIfSupported().pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DeviceHostUnavailableError",
        reason: startupError.message,
        cause: startupError,
      });
      expect(error.message).toContain("daemon.lock is not a directory");
      expect(error.message).not.toContain("private startup diagnostics");
      expect((yield* service.state).hostStatuses[LOCAL_DEVICE_HOST_ID]).toEqual({
        status: "failed",
        detail: startupError.message,
      });
    }),
  );

  it.effect("names the missing npm in the host status when device support cannot install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-no-npm-" });
      const installError = yield* ensureDeviceHub(baseDir).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.fail(
              new ProcessRunner.ProcessSpawnError({
                command: input.command,
                argumentCount: input.args.length,
                cause: PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  description: `spawn ${input.command} ENOENT`,
                }),
              }),
            ),
        }),
        Effect.flip,
      );
      const { service, settings } = yield* fixture(
        Effect.void,
        undefined,
        false,
        new DeviceHost.DeviceHostError({
          hostId: LOCAL_DEVICE_HOST_ID,
          step: "installing device support",
          cause: installError,
        }),
      );
      yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: true }));
      const detail = (yield* service.list).hostStatuses[LOCAL_DEVICE_HOST_ID]?.detail;
      expect(detail).toMatch(/\bnpm\b/);
      expect(detail).toMatch(/Node\.js/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "a Windows host",
      exitCode: 1,
      stderr: "private diagnostics",
      expected:
        "Connected over SSH, but this host runs Windows, and SSH device hosts currently need macOS or Linux. To use this machine's devices, run T3 Code on it and connect to that environment.",
    },
    {
      name: "a Windows host returning 9009",
      exitCode: 9009,
      stderr: "private diagnostics",
      expected:
        "Connected over SSH, but this host runs Windows, and SSH device hosts currently need macOS or Linux. To use this machine's devices, run T3 Code on it and connect to that environment.",
    },
    {
      name: "missing Node on a Windows host with a POSIX shell",
      exitCode: 1,
      stderr: "private diagnostics\nNode is missing from the non-interactive SSH PATH",
      expected:
        "Connected over SSH, but Node is not on this host's PATH for non-interactive SSH commands.",
    },
  ])(
    "reports SSH probe failure on $name through readiness and host status",
    ({ exitCode, stderr, expected }) =>
      Effect.gen(function* () {
        const failure = new DeviceHost.DeviceHostError({
          hostId: LOCAL_DEVICE_HOST_ID,
          step: "probe",
          cause: new SshDeviceHost.SshWindowsHostError({
            cause: new SshCommandError({
              command: ["ssh", "private arguments"],
              exitCode,
              stderr,
              message: "private diagnostics",
            }),
          }),
        });
        const { service, settings } = yield* fixture(Effect.void, undefined, false, failure);
        yield* Ref.update(settings, (current) => ({
          ...current,
          enableDeviceSupport: true,
          enableAgentDeviceAccess: true,
        }));
        for (const readiness of [service.readiness(), service.agentReadinessIfSupported()]) {
          const error = yield* readiness.pipe(Effect.flip);
          expect(error).toMatchObject({ reason: expected, cause: failure });
          expect((yield* service.state).hostStatuses[LOCAL_DEVICE_HOST_ID]).toEqual({
            status: "failed",
            detail: expected,
          });
        }
      }),
  );

  it.effect("listing and provider startup do not start helpers before consent", () =>
    Effect.gen(function* () {
      const { service, starts, requests } = yield* fixture();
      expect((yield* service.list).hostStatus).toBe("disabled");
      expect(yield* service.readinessIfSupported()).toBeNull();
      const readiness = yield* service.readiness().pipe(Effect.result);
      expect(readiness._tag).toBe("Failure");
      expect(starts).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );

  it.effect(
    "explicit setup discovers never-booted AVDs; disabling stops helpers and blocks agents",
    () =>
      Effect.gen(function* () {
        const { service, starts, settings } = yield* fixture();
        const state = yield* service.configure({ enabled: true });
        expect((yield* Ref.get(settings)).enableDeviceSupport).toBe(true);
        expect(state.devices.map((device) => [device.id, device.booted])).toEqual([
          ["Pixel_API_35", false],
        ]);
        expect(starts).toEqual(["start"]);
        const disabled = yield* service.configure({ enabled: false });
        expect(disabled.hostStatus).toBe("disabled");
        expect(disabled.devices).toEqual([]);
        expect((yield* Ref.get(settings)).enableDeviceSupport).toBe(false);
        expect(yield* service.readinessIfSupported()).toBeNull();
        expect(starts).toEqual(["start", "stop"]);
      }),
  );

  it.effect("boots a stopped Android AVD and uses its emulator serial without duplicating it", () =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture();
      yield* service.configure({ enabled: true });
      const session = yield* service.open({
        threadId: ThreadId.make("thread-1"),
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
      const state = yield* service.state;
      expect(state.devices.map((device) => device.id)).toEqual(["emulator-5554"]);
      expect(state.bootingDevices).toEqual([]);
    }),
  );

  it.effect("blocks only emulator video until ffmpeg is usable, then allows retry", () =>
    Effect.gen(function* () {
      const { service, requests, devices, encoderResult } = yield* fixture();
      devices.push(
        {
          id: DeviceId.make("physical-android"),
          name: "Pixel",
          platform: "android",
          version: "Android 15",
          booted: true,
          physical: true,
        },
        {
          id: DeviceId.make("ios-simulator"),
          name: "iPhone",
          platform: "ios",
          version: "iOS 18",
          booted: true,
          physical: false,
        },
      );
      yield* Ref.set(encoderResult, { code: 127, stdout: "", stderr: "spawn ffmpeg ENOENT" });
      const state = yield* service.configure({ enabled: true });
      expect(state.devices.map((device) => device.id)).toEqual([
        "ios-simulator",
        "physical-android",
        "Pixel_API_35",
      ]);
      const threadId = ThreadId.make("emulator-video-readiness");
      const physical = yield* service.open({
        threadId,
        deviceId: "physical-android",
        platform: "android",
      });
      const ios = yield* service.open({ threadId, deviceId: "ios-simulator", platform: "ios" });
      expect(physical.deviceId).toBe("physical-android");
      expect(ios.deviceId).toBe("ios-simulator");

      const openEmulator = service.open({
        threadId,
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      const missing = yield* openEmulator.pipe(Effect.flip);
      expect(missing.message).toMatch(/ffmpeg/i);
      expect(missing.message).toMatch(/emulator/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);
      expect((yield* service.state).bootingDevices ?? []).toEqual([]);

      yield* Ref.set(encoderResult, { code: 1, stdout: "", stderr: "cannot execute ffmpeg" });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/ffmpeg/i);
      yield* Ref.set(encoderResult, {
        code: 0,
        stdout: " V....D libx264rgb   libx264 H.264 / AVC RGB (codec h264)",
        stderr: "",
      });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/libx264/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);

      devices.push({
        id: DeviceId.make("emulator-5556"),
        name: "Already_booted",
        platform: "android",
        version: "Android 15",
        booted: true,
        physical: false,
      });
      expect(
        (yield* service
          .open({ threadId, deviceId: "emulator-5556", platform: "android" })
          .pipe(Effect.flip)).message,
      ).toMatch(/libx264/i);

      yield* Ref.set(encoderResult, { code: 0, stdout: " V....D libx264", stderr: "" });
      const emulator = yield* openEmulator;
      expect(emulator.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
    }),
  );

  it.effect("opens emulators on hosts that route their own streams without ffmpeg", () =>
    Effect.gen(function* () {
      const { service, requests, encoderResult } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { routesStreams: true },
      );
      yield* Ref.set(encoderResult, { code: 127, stdout: "", stderr: "host commands unavailable" });
      yield* service.configure({ enabled: true });
      const session = yield* service.open({
        threadId: ThreadId.make("pool-emulator"),
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
    }),
  );

  it.effect("installs agent support only after the separate agent permission", () =>
    Effect.gen(function* () {
      const { service, agentStarts, agentStops, settings } = yield* fixture();
      yield* service.configure({ enabled: true });
      expect(agentStarts).toEqual([]);
      expect(yield* service.agentReadinessIfSupported()).toBeNull();

      yield* service.configure({ agentAccessEnabled: true });
      expect(agentStarts).toEqual(["start"]);
      expect((yield* Ref.get(settings)).enableAgentDeviceAccess).toBe(true);
      expect((yield* service.state).agentAccessEnabled).toBe(true);

      yield* service.configure({ agentAccessEnabled: false, onboardingCompleted: true });
      expect(agentStops).toEqual(["stop"]);
      expect((yield* service.state).onboardingCompleted).toBe(true);
      expect((yield* Ref.get(settings)).deviceOnboardingCompleted).toBe(true);
    }),
  );
});

const layerSecretResolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const WINDOWS_HOST_GUIDANCE = new SshDeviceHost.SshWindowsHostError({ cause: null }).message;

it.effect.each([
  {
    name: "Windows exit 1",
    exitCode: 1,
    stderr: "private SSH diagnostics",
    reason: WINDOWS_HOST_GUIDANCE,
  },
  {
    name: "Windows exit 9009",
    exitCode: 9009,
    stderr: "private SSH diagnostics",
    reason: WINDOWS_HOST_GUIDANCE,
  },
  {
    name: "untrusted host key",
    exitCode: 255,
    stderr: "Host key verification failed.\r\n",
    reason:
      "SSH encountered an untrusted host key while connecting to probe.test from the machine running this T3 Code server. Connect once with ssh from there to identify the host and verify its key before accepting it.",
  },
  {
    name: "unrecognized SSH failure",
    exitCode: 255,
    stderr: "private SSH diagnostics",
    reason: "Could not connect to this host over SSH.",
  },
])("Test connection preserves $name guidance across the wire", ({ exitCode, stderr, reason }) =>
  Effect.gen(function* () {
    const { host } = yield* fixture();
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, host),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Testing SSH does not install local tools"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Testing SSH makes no hub requests")),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return Effect.die("Unexpected command");
          const config = command.args.includes("-G");
          const windows = command.args.includes("echo %OS% $env:OS");
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(
                new TextEncoder().encode(
                  config ? "hostname 192.0.2.1\nport 22\n" : windows ? "Windows_NT\r\n" : "",
                ),
              ),
              stderr: Stream.make(new TextEncoder().encode(stderr)),
              all: Stream.empty,
              exitCode: Effect.succeed(
                ChildProcessSpawner.ExitCode(config || windows ? 0 : exitCode),
              ),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          );
        }),
      ),
    );
    const error = yield* service
      .testHost({
        kind: "ssh",
        id: "probe",
        label: "Probe test",
        target: "probe.test",
        port: 2222,
      })
      .pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "DeviceHostUnavailableError",
      hostId: "probe",
      hostLabel: "Probe test",
      reason,
    });
    const codec = Schema.fromJsonString(DeviceError);
    const decoded = yield* Schema.decodeEffect(codec)(yield* Schema.encodeEffect(codec)(error));
    expect(decoded.message).toBe(`Probe test is unavailable: ${reason}`);
    expect(decoded.message).not.toContain("private SSH diagnostics");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        layerSecretResolver,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-probe-" }),
        NodeCrypto.layer,
        NetService.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("publishes boot progress and does not restore sessions after support is disabled", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const { service } = yield* fixture(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
    );
    yield* service.configure({ enabled: true });
    const opening = yield* service
      .open({ threadId: ThreadId.make("thread-1"), deviceId: "Pixel_API_35", platform: "android" })
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(started);
    expect((yield* service.state).bootingDevices?.map((device) => device.name)).toEqual([
      "Pixel_API_35",
    ]);
    yield* service.configure({ enabled: false });
    yield* Deferred.succeed(finish, undefined);
    expect((yield* Fiber.join(opening))._tag).toBe("Failure");
    const state = yield* service.state;
    expect(state.hostStatus).toBe("disabled");
    expect(state.devices).toEqual([]);
    expect(state.sessions).toEqual([]);
    expect(state.bootingDevices).toEqual([]);
  }),
);

it.effect.each([
  { case: "drops it on a host that ends devices itself", endsDevices: true, kept: 0 },
  {
    case: "keeps it on a host that can miss a device for one listing",
    endsDevices: false,
    kept: 1,
  },
])("when a host stops listing a session's device, $case", ({ endsDevices, kept }) =>
  Effect.gen(function* () {
    const { service, endDevice } = yield* fixture(
      Effect.void,
      undefined,
      false,
      undefined,
      false,
      undefined,
      { endsDevices },
    );
    yield* service.configure({ enabled: true });
    const threadId = ThreadId.make("ended-by-host");
    yield* service.open({ threadId, deviceId: "Pixel_API_35", platform: "android" });
    expect((yield* service.state).sessions.map((session) => session.deviceId)).toEqual([
      "emulator-5554",
    ]);
    endDevice();
    yield* service.list;
    expect((yield* service.state).sessions).toHaveLength(kept);
  }),
);

describe("device discovery after server restart", () => {
  it.effect("captures an explicit device before any client lists devices", () =>
    Effect.gen(function* () {
      const { service, settings, requests } = yield* fixture();
      yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: true }));
      expect((yield* service.state).devices).toEqual([]);
      const capture = yield* service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") });
      expect(capture.device.id).toBe("Pixel_API_35");
      expect(capture.png).toEqual(minimalPng);
      expect(requests.some((url) => url.endsWith("/api/devices"))).toBe(true);
    }),
  );
});

describe("device screenshots", () => {
  it.effect("drops text that adb prints around the PNG", () =>
    Effect.gen(function* () {
      const { service, settings, screenshotBody } = yield* fixture();
      yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: true }));
      const warning = new TextEncoder().encode("[Warning] Multiple displays were found\n");
      yield* Ref.set(screenshotBody, Uint8Array.from([...warning, ...minimalPng, 10]));
      const capture = yield* service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") });
      expect(capture.png).toEqual(minimalPng);
    }),
  );

  it.effect("fails instead of returning bytes that hold no complete PNG", () =>
    Effect.gen(function* () {
      const { service, settings, screenshotBody } = yield* fixture();
      yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: true }));
      yield* Ref.set(screenshotBody, minimalPng.subarray(0, 30));
      const error = yield* Effect.flip(
        service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") }),
      );
      expect(error).toMatchObject({ _tag: "DeviceOperationError", reason: "hub_rejected" });
    }),
  );
});

const missingPlistMessage =
  "[apple-utils] Failed to read CoreSimulator plist at /Users/test/Library/Developer/CoreSimulator/Devices/deleted-simulator/device.plist:";

it.effect("keeps other discovery warnings and clears them when only a deleted plist remains", () =>
  Effect.gen(function* () {
    const { service, discoveryErrors } = yield* fixture();
    const missing = {
      message: missingPlistMessage,
      error: "Error: ENOENT: no such file or directory",
    };
    yield* Ref.set(discoveryErrors, [missing, { message: "Android discovery failed." }]);
    const initial = yield* service.configure({ enabled: true });
    expect(initial.hostStatusDetail).toBe("Android discovery failed.");
    yield* Ref.set(discoveryErrors, [missing]);
    const refreshed = yield* service.list;
    expect(refreshed.hostStatusDetail).toBeUndefined();
    expect(refreshed.hostStatuses.local?.detail).toBeUndefined();
  }),
);

it.effect("hides Android discovery failures when the host has no Android SDK", () =>
  Effect.gen(function* () {
    const { service, discoveryErrors, androidAvailable } = yield* fixture();
    const avdmanagerFailure = { message: "[android-utils] Failed to run `avdmanager list avd`:" };
    yield* Ref.set(discoveryErrors, [avdmanagerFailure, { message: "iOS discovery failed." }]);
    yield* Ref.set(androidAvailable, false);
    const withoutSdk = yield* service.configure({ enabled: true });
    expect(withoutSdk.hostStatusDetail).toBe("iOS discovery failed.");
    yield* Ref.set(androidAvailable, true);
    const withSdk = yield* service.list;
    expect(withSdk.hostStatusDetail).toBe(`${avdmanagerFailure.message}\niOS discovery failed.`);
  }),
);

// The hub reports `error` as a util.inspect of Node's exec error.
const simctlMessage = "[apple-utils] Failed to run `xcrun simctl list devices --json`:";
const simctlCause =
  "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=60): Unable to connect to CoreSimulatorService [xcrun shim fail mode]";
const simctlError = `Error: Command failed: xcrun simctl list devices --json
${simctlCause}

    at genericNodeError (node:internal/errors:986:15)
    at wrappedFn (node:internal/errors:540:14)
    at ChildProcess.exithandler (node:child_process:417:12)
    at ChildProcess._handle.onexit (node:internal/child_process:335:5) {
  code: 1,
  killed: false,
  signal: null,
  cmd: 'xcrun simctl list devices --json',
  stdout: '',
  stderr: '${simctlCause}\\n'
}`;
const avdmanager = "/Users/test/Library/Android/sdk/cmdline-tools/latest/bin/avdmanager";
const avdmanagerError = `Error: spawn ${avdmanager} ENOENT
    at ChildProcess._handle.onexit (node:internal/child_process:316:19)
    at onErrorNT (node:internal/child_process:524:16) {
  errno: -2,
  code: 'ENOENT',
  syscall: 'spawn ${avdmanager}',
  path: '${avdmanager}',
  spawnargs: [ 'list', 'avd' ],
  cmd: '${avdmanager} list avd',
  stdout: '',
  stderr: ''
}`;

it.effect("keeps the cause from the hub's error in discovery warnings, without the stack", () =>
  Effect.gen(function* () {
    const { service, discoveryErrors } = yield* fixture();
    yield* Ref.set(discoveryErrors, [
      { message: simctlMessage, error: simctlError },
      { message: "[android-utils] Failed to run `avdmanager list avd`:", error: avdmanagerError },
    ]);
    const state = yield* service.configure({ enabled: true });
    expect(state.hostStatusDetail).toBe(
      [
        `${simctlMessage} Error: Command failed: xcrun simctl list devices --json ${simctlCause}`,
        `[android-utils] Failed to run \`avdmanager list avd\`: Error: spawn ${avdmanager} ENOENT`,
      ].join("\n"),
    );
    expect(state.hostStatusDetail).not.toContain("    at ");
    expect(state.hostStatusDetail).not.toContain("stderr:");
  }),
);

it.effect(
  "keeps the last simulators while simctl cannot list them, and drops them once it can",
  () =>
    Effect.gen(function* () {
      const { service, devices, discoveryErrors } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      } as const;
      devices.push(simulator, { ...simulator, id: DeviceId.make("pixel"), platform: "android" });
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      yield* service.agentReadinessIfSupported();
      devices.length = 0;
      yield* Ref.set(discoveryErrors, [{ message: simctlMessage }]);
      const failed = yield* service.list;
      expect(failed.devices.map((device) => device.id)).toEqual(["iphone", "Pixel_API_35"]);
      expect(failed.hostStatuses.local).toEqual({
        status: "ready",
        detail: simctlMessage,
        incompletePlatforms: ["ios"],
      });
      yield* service.agentReadinessIfSupported();
      expect((yield* service.state).hostStatuses.local).toEqual(failed.hostStatuses.local);
      yield* Ref.set(discoveryErrors, []);
      const recovered = yield* service.list;
      expect(recovered.devices.map((device) => device.id)).toEqual(["Pixel_API_35"]);
      expect(recovered.hostStatuses.local).toEqual({ status: "ready" });
    }),
);

it.effect.each([
  {
    ios: true,
    android: true,
    incompletePlatforms: ["ios", "android"],
    kept: ["iphone", "Pixel_API_35"],
  },
  { ios: true, android: false, incompletePlatforms: ["ios"], kept: ["iphone"] },
  { ios: false, android: true, incompletePlatforms: ["android"], kept: ["Pixel_API_35"] },
] as const)(
  "keeps the devices of listable platforms when the hub does not answer within 40 seconds (iOS: $ios, Android SDK: $android)",
  ({ ios, android, incompletePlatforms, kept }) =>
    Effect.gen(function* () {
      const { service, devices, listing, androidAvailable, iosAvailable } = yield* fixture();
      yield* Ref.set(androidAvailable, android);
      yield* Ref.set(iosAvailable, ios);
      devices.push({
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      yield* service.configure({ enabled: true });
      listing.hangs = true;
      const listed = yield* service.list.pipe(Effect.forkScoped);
      yield* Deferred.await(listing.requested);
      yield* TestClock.adjust("40 seconds");
      const timedOut = yield* Fiber.join(listed);
      expect(timedOut.devices.map((device) => device.id)).toEqual(kept);
      expect(timedOut.hostStatuses.local).toEqual({
        status: "ready",
        detail: "The device hub did not answer within 40 seconds.",
        incompletePlatforms,
      });
    }),
);

it.effect("does not open a retained pre-boot entry when the post-boot listing is incomplete", () =>
  Effect.gen(function* () {
    const afterBoot = { run: Effect.void as Effect.Effect<void> };
    const android = yield* fixture(Effect.suspend(() => afterBoot.run));
    afterBoot.run = Effect.sync(() => {
      android.listing.hangs = true;
    });
    yield* android.service.configure({ enabled: true });
    const opening = yield* android.service
      .open({
        threadId: ThreadId.make("boot-timeout"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip, Effect.forkScoped);
    yield* Deferred.await(android.listing.requested);
    yield* TestClock.adjust("40 seconds");
    expect((yield* Fiber.join(opening))._tag).toBe("DeviceNotFoundError");
    expect((yield* android.service.state).sessions).toEqual([]);
  }),
);

it.effect.each([
  {
    diagnostic: "Insufficient disk space at /private/user/path",
    reason: "disk_space",
    message: "not enough free disk space",
  },
  {
    diagnostic: "Timed out spawning /private/user/command",
    reason: "timeout",
    message: "did not become ready in time",
  },
  {
    diagnostic:
      "The emulator process exited with code 1.\nTry manually: emulator -avd Pixel_API_35",
    reason: "launch_failed",
    message: "could not start",
  },
] as const)("normalizes boot failure: $reason", ({ diagnostic, message }) =>
  Effect.gen(function* () {
    const { service } = yield* fixture(Effect.void, diagnostic);
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-failure"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(error.message).toContain(message);
    expect(error.message).toContain(diagnostic);
    expect((yield* service.state).bootingDevices).toEqual([]);
  }),
);

// regression: #22012 report Android emulator boot failures
it.effect("includes nested hub boot diagnostics and bounds them to 2,000 characters", () =>
  Effect.gen(function* () {
    const diagnostic = "Error: emulator binary missing\n" + "diagnostic output\n".repeat(200);
    const { service } = yield* fixture(Effect.void, {
      error: "Failed to spawn emulator",
      errors: [{ message: "Failed to launch emulator binary", error: diagnostic }],
    });
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("nested-boot-failure"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    if (error._tag !== "DeviceBootError") return;
    const expected = `Failed to spawn emulator\n\nFailed to launch emulator binary\n\n${diagnostic}`;
    expect(error.diagnostics).toBe(`${expected.slice(0, 1_999)}…`);
    expect(error.diagnostics).toHaveLength(2_000);
    expect(error.message).toContain(error.diagnostics);
    const roundTrip = decodeBootError(encodeBootError(error));
    expect(roundTrip.message).toBe(error.message);
    expect((yield* service.state).bootingDevices).toEqual([]);
  }),
);

it.effect("keeps shutdown successful when subsequent discovery fails", () =>
  Effect.gen(function* () {
    const { service } = yield* fixture(Effect.void, undefined, true);
    yield* service.configure({ enabled: true });
    const threadId = ThreadId.make("shutdown-refresh");
    const session = yield* service.open({
      threadId,
      deviceId: "Pixel_API_35",
      platform: "android",
    });
    yield* service.close({ threadId, deviceId: session.deviceId, shutdown: true });
    const state = yield* service.state;
    expect(state.sessions).toEqual([]);
    expect(state.devices.find((device) => device.id === session.deviceId)?.booted).toBe(false);
  }),
);

it.effect.each(["shutdown", "close"] as const)(
  "%s releases iOS capture and the session's launcher so reopening uses a fresh session",
  (operation) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("11111111-1111-1111-1111-111111111111");
      const threadId = ThreadId.make("capture-recovery");
      let booted = true;
      let capture: number | null = null;
      let generation = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators: [
                  {
                    id: deviceId,
                    name: "iPhone",
                    platform: "ios",
                    version: "26",
                    physical: false,
                    booted,
                  },
                ],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/start") capture ??= ++generation;
          else if (path === "/vendor/serve-sim/grid/api/shutdown") {
            if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
            expect(decodeJson(new TextDecoder().decode(request.body.body))).toEqual({
              udid: deviceId,
            });
            capture = null;
            booted = false;
          } else if (path === "/api/devices/shutdown") {
            // This route powers off without releasing serve-sim's cached capture.
            booted = false;
          } else if (path === "/api/devices/boot") booted = true;
          else throw new Error(`Unexpected hub path: ${path}`);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: deviceId }));
        }),
      );
      const run = (command: string) =>
        Effect.succeed({
          code: 0,
          stdout: command === "xcrun" ? '{"devices":{}}' : "",
          stderr: "",
        });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const launchers = new Set(["t3-from-a-previous-run"]);
      const released: Array<[string, boolean]> = [];
      // Whether the device was still on when each session was released.
      const releasedWhileBooted: Array<boolean> = [];
      let pauseBind: { entered: Deferred.Deferred<void>; proceed: Deferred.Deferred<void> } | null =
        null;
      const service = yield* DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        undefined,
        undefined,
        {
          bind: ({ session }) =>
            Effect.gen(function* () {
              if (pauseBind) {
                yield* Deferred.succeed(pauseBind.entered, undefined);
                yield* Deferred.await(pauseBind.proceed);
              }
              launchers.add(session);
              return session;
            }),
          prune: (live) =>
            Effect.sync(() => {
              for (const session of launchers) if (!live.has(session)) launchers.delete(session);
            }),
          // Records whether the launcher still existed, since its close runs through it.
          release: (launcher) =>
            Effect.sync(() => {
              released.push([launcher, launchers.has(launcher)]);
              releasedWhileBooted.push(booted);
            }),
        },
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(launchers).toEqual(new Set());
      const input = { threadId, deviceId, platform: "ios" as const };
      const other = { ...input, threadId: ThreadId.make("capture-recovery-other") };
      const target = (thread: ThreadId) => ({
        threadId: thread,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
      });
      const bind = Effect.fnUntraced(function* (open: typeof input) {
        yield* service.open(open);
        yield* service.agentLauncher({ ...target(open.threadId), targetArgs: [] });
        return yield* agentDeviceSession(open.threadId, LOCAL_DEVICE_HOST_ID, deviceId);
      }, Effect.provide(NodeCrypto.layer));
      const session = yield* bind(input);
      yield* bind(other);
      expect(capture).toBe(1);
      expect(launchers.size).toBe(2);
      if (operation === "shutdown") yield* service.shutdown(input);
      else yield* service.close({ threadId, deviceId, shutdown: true });
      expect(capture).toBeNull();
      expect((yield* service.state).sessions).toEqual([]);
      expect(launchers).toEqual(new Set());
      // Retiring a session ends its agent-device session too, which releases the device claim.
      // Powering the device off retires the other thread's session on it as well.
      const firstOther = yield* agentDeviceSession(
        other.threadId,
        LOCAL_DEVICE_HOST_ID,
        deviceId,
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(new Set(released.map(([launcher]) => launcher))).toEqual(
        new Set([session, firstOther]),
      );
      expect(released.every(([, existed]) => existed)).toBe(true);
      // agent-device can close the session's app only while the device is on.
      expect(releasedWhileBooted).toEqual([true, true]);
      // A device_open that was still preparing when the close landed.
      expect(yield* service.agentLauncher({ ...target(threadId), targetArgs: [] })).toEqual(
        Option.none(),
      );
      expect(launchers).toEqual(new Set());
      expect(yield* bind(input)).toBe(session);
      // Reopening the same device ends nothing.
      expect(released).toHaveLength(2);
      expect(capture).toBe(2);
      expect((yield* service.state).sessions).toHaveLength(1);
      const otherSession = yield* bind(other);
      yield* service.close({ threadId: other.threadId });
      expect(launchers).toEqual(new Set([session]));
      expect(released.slice(2)).toEqual([[otherSession, true]]);
      expect(otherSession).not.toBe(session);
      // A caller interrupted after retirement committed, while a bind holds the launcher lock.
      pauseBind = { entered: yield* Deferred.make<void>(), proceed: yield* Deferred.make<void>() };
      const binding = yield* Effect.forkChild(
        service.agentLauncher({ ...target(threadId), targetArgs: [] }),
      );
      yield* Deferred.await(pauseBind.entered);
      const updates = yield* service.subscribe;
      if (operation === "close") {
        const retiring = yield* Effect.forkChild(service.close({ threadId }));
        expect((yield* PubSub.take(updates)).sessions).toEqual([]);
        yield* service.refreshHosts;
        expect((yield* service.state).sessions).toEqual([]);
        yield* Effect.sync(() => retiring.interruptUnsafe());
        yield* Deferred.succeed(pauseBind.proceed, undefined);
        yield* Fiber.join(binding);
        yield* Fiber.await(retiring);
        expect(launchers).toEqual(new Set());
      } else {
        // Shutdown waits for the launcher lock so it can release the bound launcher before power-off.
        const shuttingDown = yield* Effect.forkChild(service.shutdown(input));
        yield* Deferred.succeed(pauseBind.proceed, undefined);
        yield* Fiber.join(binding);
        yield* Fiber.join(shuttingDown);
        expect((yield* service.state).sessions).toEqual([]);
        expect(launchers).toEqual(new Set());
      }
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect("leaves a session its host leases to every thread open when one thread closes", () =>
  Effect.gen(function* () {
    const deviceId = DeviceId.make("33333333-3333-3333-3333-333333333333");
    const http = HttpClient.make((request) =>
      Effect.sync(() =>
        new URL(request.url).pathname === "/api/devices"
          ? HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators: [
                  {
                    id: deviceId,
                    name: "iPhone",
                    platform: "ios",
                    version: "26",
                    physical: false,
                    booted: true,
                  },
                ],
              }),
            )
          : HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: deviceId })),
      ),
    );
    const run = (command: string) =>
      Effect.succeed({
        code: 0,
        stdout: command === "xcrun" ? '{"devices":{}}' : "",
        stderr: "",
      });
    const ready: DeviceHost.DeviceHostAgentReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        ...makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        agentEndpoint: () =>
          Effect.succeed({
            baseUrl: "http://agent.test",
            token: "agent-token",
            agentDeviceId: null,
            session: "lease-session",
          }),
      },
      helpers: { serveSimAxSettings: null, serveSimCli: null },
      run,
      agentDevice: null,
    };
    const host: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "Pool",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        kind: "local",
        label: "Pool",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: true,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.succeed(ready),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const released: string[] = [];
    const service = yield* DeviceService.makeWithHosts(
      new Map([[host.id, host]]),
      undefined,
      () => Effect.succeed("agent-device.json"),
      undefined,
      {
        bind: ({ session }) => Effect.succeed(session),
        prune: () => Effect.void,
        release: (launcher) => Effect.sync(() => void released.push(launcher)),
      },
    ).pipe(Effect.provide(NodeCrypto.layer));
    const threads = [ThreadId.make("pool-a"), ThreadId.make("pool-b")];
    for (const threadId of threads) {
      yield* service.open({ threadId, deviceId, platform: "ios" });
      const target = { threadId, hostId: LOCAL_DEVICE_HOST_ID, deviceId };
      const agent = yield* service.agentTarget(target);
      expect(agent.session).toBe("lease-session");
      yield* service.agentLauncher({ ...target, targetArgs: agent.args });
    }
    yield* service.close({ threadId: threads[0]! });
    expect(released).toEqual([]);
  }).pipe(
    Effect.provide(
      ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
    ),
  ),
);

it.effect.each([
  { hubReports: "off", outcome: "succeeds" },
  { hubReports: "booted", outcome: "fails" },
  { hubReports: "missing", outcome: "fails" },
] as const)(
  "iOS shutdown $outcome when serve-sim rejects it and the hub reports the simulator $hubReports",
  ({ hubReports, outcome }) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("22222222-2222-2222-2222-222222222222");
      const paths: string[] = [];
      let listed: "booted" | "off" | "missing" = "booted";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators:
                  listed === "missing"
                    ? []
                    : [
                        {
                          id: deviceId,
                          name: "iPhone",
                          platform: "ios",
                          version: "26",
                          physical: false,
                          booted: listed === "booted",
                        },
                      ],
                errors: listed === "missing" ? [{ message: "simctl list failed" }] : [],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/shutdown") {
            // serve-sim runs `simctl shutdown` bare and returns its failure as-is.
            listed = hubReports;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { ok: false, error: "Unable to shutdown device in current state: Shutdown" },
                { status: 500 },
              ),
            );
          }
          throw new Error(`Unexpected hub path: ${path}`);
        }),
      );
      const run = (command: string) =>
        Effect.succeed({
          code: 0,
          stdout: command === "xcrun" ? '{"devices":{}}' : "",
          stderr: "",
        });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      yield* service.list;
      const exit = yield* Effect.exit(service.shutdown({ deviceId, platform: "ios" }));
      expect(paths.filter((path) => path.endsWith("shutdown"))).toEqual([
        "/vendor/serve-sim/grid/api/shutdown",
      ]);
      if (outcome === "succeeds") {
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(false);
      } else {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(true);
      }
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect.each([LOCAL_DEVICE_HOST_ID, "ssh-fixture"])(
  "retains hub inventory on %s when AVD enumeration fails and recovers on retry",
  (hostId) =>
    Effect.gen(function* () {
      let enumeration = { code: 1, stdout: "private stdout", stderr: "private stderr" };
      const run = (command: string) =>
        Effect.sync(() =>
          command === "xcrun" ? { code: 0, stdout: '{"devices":{}}', stderr: "" } : enumeration,
        );
      const hubDevices = [
        { id: "iphone", name: "iPhone", platform: "ios", physical: false },
        { id: "phone", name: "Pixel", platform: "android", physical: true },
        { id: "emulator-5554", name: "Running_AVD", platform: "android", physical: false },
      ].map((device) => ({ ...device, booted: true, version: "test" }));
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ simulators: hubDevices.slice(0, 1), emulators: hubDevices.slice(1) }),
          ),
        ),
      );
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: hostId,
        label: "Test device host",
        summary: Effect.succeed({
          id: hostId,
          kind: hostId === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
          label: "Test device host",
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stop: Effect.void,
        stopAgent: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[hostId, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      const incomplete = yield* service.list;
      expect(incomplete.devices).toEqual(hubDevices.map((device) => ({ ...device, hostId })));
      expect(incomplete.hostStatuses[hostId]).toEqual({
        status: "ready",
        androidDiscoveryIncomplete: true,
        detail:
          "Could not list Android virtual devices (emulator -list-avds, exit code 1). Discovered devices remain available.",
      });
      if (hostId === LOCAL_DEVICE_HOST_ID) {
        expect(incomplete.hostStatusDetail).toBe(incomplete.hostStatuses[hostId]?.detail);
      }

      enumeration = { code: 0, stdout: "Running_AVD\r\nStopped_AVD\nStopped_AVD\n", stderr: "" };
      const recovered = yield* service.retryHost(hostId);
      expect(recovered.devices).toEqual([
        ...hubDevices.map((device) => ({ ...device, hostId })),
        {
          hostId,
          id: "Stopped_AVD",
          name: "Stopped_AVD",
          platform: "android",
          version: "Android",
          booted: false,
          physical: false,
        },
      ]);
      expect(recovered.hostStatuses[hostId]).toEqual({ status: "ready" });
      if (hostId === LOCAL_DEVICE_HOST_ID) expect(recovered.hostStatusDetail).toBeUndefined();
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect("retry keeps device and agent consent unchanged", () =>
  Effect.gen(function* () {
    const { service, starts, agentStarts } = yield* fixture();
    yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
    expect(starts).toEqual([]);
    expect(agentStarts).toEqual([]);
    yield* service.configure({ enabled: true });
    yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
    expect(agentStarts).toEqual([]);
    yield* service.configure({ agentAccessEnabled: true });
    const before = agentStarts.length;
    yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
    expect(agentStarts.length).toBe(before + 1);
  }),
);

it.effect("failed read-only discovery preserves lifecycle status and installed inventory", () =>
  Effect.gen(function* () {
    const { service, starts } = yield* fixture(Effect.void, undefined, false, undefined, true);
    const state = yield* service.inspect;
    expect(state.supportsToolInspection).toBe(true);
    expect(state.hostStatus).toBe("disabled");
    expect(state.hosts[0]?.hubInstalled).toBe(true);
    expect(state.hosts[0]?.toolInspectionError).toContain("Reconnect the host");
    expect(starts).toEqual([]);
  }),
);

it.effect(
  "manual updates install only the selected tool without enabling access or starting helpers",
  () =>
    Effect.gen(function* () {
      const installed: string[] = [];
      const { service, starts, agentStarts, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        (tool) =>
          Effect.sync(() => {
            installed.push(tool);
          }),
      );
      const before = yield* service.state;
      const state = yield* service.updateTool("agent");
      expect(installed).toEqual(["agent"]);
      expect(state.supportsToolUpdate).toBe(true);
      expect(state.hostStatus).toBe(before.hostStatus);
      expect(state.agentAccessEnabled).toBe(before.agentAccessEnabled);
      expect(state.revision).toBeGreaterThan(before.revision);
      expect(starts).toEqual([]);
      expect(agentStarts).toEqual([]);
      expect(requests).toEqual([]);
      yield* service.updateTool("hub");
      expect(installed).toEqual(["agent", "hub"]);
    }),
);

it.effect("failed manual installation leaves lifecycle state unchanged and can be retried", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const { service, starts, agentStarts } = yield* fixture(
      Effect.void,
      undefined,
      false,
      undefined,
      false,
      () =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new DeviceOperationError({
                  operation: "update device tool",
                  reason: "command_failed",
                  cause: new Error("offline"),
                }),
              )
            : Effect.void,
        ),
    );
    const before = yield* service.state;
    const result = yield* service.updateTool("agent").pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(yield* service.state).toEqual(before);
    yield* service.updateTool("agent");
    expect(attempts).toBe(2);
    expect(starts).toEqual([]);
    expect(agentStarts).toEqual([]);
  }),
);

it.effect("reconciles SSH host settings without publishing no-op changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-reconcile-" });
    const settings = yield* ServerSettings.ServerSettingsService;
    // Each change is acknowledged after reconciliation consumed it, so no-ops are observable.
    const changes = yield* Queue.unbounded<{ value: Settings; done: Deferred.Deferred<void> }>();
    const removedFiles: string[] = [];
    const localHost: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        label: "Local",
        kind: "local",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      current: Effect.succeed(null),
      ensureReady: () => Effect.die("Unexpected device launch"),
      ensureAgentReady: () => Effect.die("Unexpected agent launch"),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, localHost),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(
            Stream.flatMap(({ value, done }) =>
              Stream.make(value).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      }),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          remove: (file) => Effect.sync(() => void removedFiles.push(file)),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Unexpected helper launch"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(new TextEncoder().encode("hostname 192.0.2.1\nport 22\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    );
    const update = Effect.fnUntraced(function* (deviceHosts: ReadonlyArray<SshDeviceHostConfig>) {
      const value = yield* settings.updateSettings({ deviceHosts: [...deviceHosts] });
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(changes, { value, done });
      yield* Deferred.await(done);
      return yield* service.state;
    });

    const initial = yield* service.state;
    expect(yield* update([])).toEqual(initial);

    const host: SshDeviceHostConfig = {
      kind: "ssh",
      id: "remote",
      label: "Remote",
      target: "remote-fixture",
    };
    const added = yield* update([host]);
    expect(added.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID, host.id]);
    expect(yield* update([{ ...host }])).toEqual(added);

    yield* service.setHostStatus(host.id, { status: "failed", detail: "stale" });
    const removed = yield* update([]);
    expect(removed.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID]);
    expect(removed.hostStatuses[host.id]).toBeUndefined();
    expect(removedFiles).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        layerSecretResolver,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect.each(["exit", "missing"] as const)(
  "a failed tool update reports a safe %s failure",
  (failure) =>
    Effect.gen(function* () {
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Test server",
          platforms: [],
          hubInstalled: false,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
        ensureReady: () => Effect.die("Updating a tool does not start the hub"),
        ensureAgentReady: () => Effect.die("Updating a tool does not start the agent"),
        current: Effect.succeed(null),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const npmFailure = {
        code: ChildProcessSpawner.ExitCode(243),
        stdout: "",
        stderr: "npm error EACCES https://private:credential@registry.example.test/expo-device-hub",
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
      const service = yield* DeviceService.make.pipe(
        Effect.provideService(DeviceHost.DeviceHost, host),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: ({ command, args }) =>
            failure === "exit"
              ? Effect.succeed(npmFailure)
              : Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command,
                    argumentCount: args.length,
                    cause: PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                      description: "private diagnostic text",
                    }),
                  }),
                ),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Updating a tool makes no hub requests")),
        ),
      );

      const error = yield* service.updateTool("hub").pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DeviceOperationError",
        reason: failure === "exit" ? "command_failed" : "package_manager_missing",
      });
      expect(error.message).toBe(
        failure === "exit"
          ? "Device update device tool failed: The device command failed (exit code 243)."
          : "Device update device tool failed: Device support needs npm, which is not on the T3 server's PATH. Install npm (it comes with Node.js from nodejs.org), restart T3 Code, then retry.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ enableDeviceSupport: true }),
          layerSecretResolver,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-update-" }),
          NodeCrypto.layer,
          NetService.layer,
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

describe("agent session release on close", () => {
  const openClaim = (
    service: DeviceService.DeviceService["Service"],
    threadId: ThreadId,
    deviceId = "Pixel_API_35",
  ) => service.open({ threadId, deviceId, platform: "android" });

  it.effect("releases only the caller's session, keeps the device booted, and is idempotent", () =>
    Effect.gen(function* () {
      const { service, closedSessions, requests } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("closing");
      const other = ThreadId.make("other");
      const session = yield* openClaim(service, threadId);
      yield* openClaim(service, other, session.deviceId);
      yield* service.close({ threadId, deviceId: session.deviceId });
      yield* service.close({ threadId, deviceId: session.deviceId });
      const name = yield* agentDeviceSession(threadId, session.hostId, session.deviceId).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(closedSessions).toEqual([
        {
          jsonrpc: "2.0",
          id: name,
          method: "agent_device.command",
          params: { command: "close", session: name, positionals: [], flags: {} },
        },
      ]);
      const state = yield* service.state;
      expect(state.sessions.map((entry) => entry.threadId)).toEqual([other]);
      expect(state.devices.find((entry) => entry.id === session.deviceId)?.booted).toBe(true);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
    }),
  );

  it.effect.each(["reject", "http_error", "malformed"] as const)(
    "retains retryable state on %s",
    (failure) =>
      Effect.gen(function* () {
        let fail = true;
        const { service, requests, closedSessions } = yield* fixture(
          Effect.void,
          undefined,
          false,
          undefined,
          false,
          undefined,
          { onClose: Effect.sync(() => (fail ? failure : "ok")) },
        );
        yield* service.configure({ enabled: true, agentAccessEnabled: true });
        const threadId = ThreadId.make("retry");
        yield* openClaim(service, threadId);
        const exit = yield* Effect.exit(service.close({ threadId, shutdown: true }));
        expect(Exit.isFailure(exit)).toBe(true);
        expect((yield* service.state).sessions).toHaveLength(1);
        expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
        fail = false;
        yield* service.close({ threadId });
        expect((yield* service.state).sessions).toHaveLength(0);
        expect(closedSessions).toHaveLength(2);
      }),
  );

  it.effect.each([false, true])("accepts a missing agent session, shutdown=%s", (shutdown) =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.succeed("missing") },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("no-claim");
      yield* openClaim(service, threadId);
      yield* service.close({ threadId, shutdown });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(shutdown);
    }),
  );

  it.effect("retries shutdown after the first attempt already released the agent session", () =>
    Effect.gen(function* () {
      let released = false;
      const { service, connection } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          onClose: Effect.sync(() => {
            const result = released ? "missing" : "ok";
            released = true;
            return result;
          }),
        },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("retry-shutdown");
      yield* openClaim(service, threadId);
      connection.failShutdown = true;
      expect(Exit.isFailure(yield* Effect.exit(service.close({ threadId, shutdown: true })))).toBe(
        true,
      );
      expect((yield* service.state).sessions).toHaveLength(1);
      connection.failShutdown = false;
      yield* service.close({ threadId, shutdown: true });
      expect((yield* service.state).sessions).toHaveLength(0);
    }),
  );

  it.effect("releases the post-boot agentTarget session for a cold Android AVD", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("cold-avd");
      const before = yield* service.agentTarget({
        threadId,
        hostId: "local",
        deviceId: "Pixel_API_35",
      });
      const session = yield* openClaim(service, threadId);
      const after = yield* service.agentTarget({
        threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(after.args[3]).not.toBe(before.args[3]);
      yield* service.close({ threadId });
      expect(closedSessions).toEqual([
        expect.objectContaining({ params: expect.objectContaining({ session: after.args[3] }) }),
      ]);
    }),
  );

  it.effect("retains an SSH record during reconnect and releases it on retry", () =>
    Effect.gen(function* () {
      const { service, connection, closedSessions, agentStarts } = yield* fixture();
      connection.kind = "ssh";
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("ssh-reconnect");
      yield* openClaim(service, threadId);
      const starts = agentStarts.length;
      connection.online = false;
      expect(Exit.isFailure(yield* Effect.exit(service.close({ threadId })))).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);
      expect(closedSessions).toHaveLength(0);
      expect(agentStarts).toHaveLength(starts);
      connection.online = true;
      yield* service.close({ threadId });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(closedSessions).toHaveLength(1);
    }),
  );
  it.effect("releases peer claims before a close shuts down", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("shutting-down");
      const other = ThreadId.make("peer");
      const session = yield* openClaim(service, threadId);
      yield* openClaim(service, other, session.deviceId);
      yield* service.close({ threadId, shutdown: true });
      expect((yield* service.state).sessions).toHaveLength(0);
      yield* service.close({ threadId: other });
      expect((yield* service.state).sessions).toHaveLength(0);
      const names = yield* Effect.forEach([threadId, other], (thread) =>
        agentDeviceSession(thread, session.hostId, session.deviceId),
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(
        closedSessions.map((body) => (body as { params: { session: string } }).params.session),
      ).toEqual(names);
    }),
  );

  it.effect(
    "shutdown releases active agent sessions across threads, respects SSH reconnect, and still powers off without an active session",
    () =>
      Effect.gen(function* () {
        const { service, connection, closedSessions, requests } = yield* fixture();
        yield* service.configure({ enabled: true, agentAccessEnabled: true });
        const threadId = ThreadId.make("shutdown-owner");
        const other = ThreadId.make("shutdown-peer");
        const session = yield* openClaim(service, threadId);
        yield* openClaim(service, other, session.deviceId);

        // With active sessions, shutdown releases every agent session before powering off.
        yield* service.shutdown({
          hostId: session.hostId,
          deviceId: session.deviceId,
          platform: session.platform,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(
          (yield* service.state).devices.some(
            (entry) => entry.id === session.deviceId && entry.booted,
          ),
        ).toBe(false);
        const names = yield* Effect.forEach([threadId, other], (thread) =>
          agentDeviceSession(thread, session.hostId, session.deviceId),
        ).pipe(Effect.provide(NodeCrypto.layer));
        expect(
          closedSessions.map((body) => (body as { params: { session: string } }).params.session),
        ).toEqual(names);
        const shutdownCountAfterSessions = requests.filter((url) =>
          url.endsWith("/shutdown"),
        ).length;
        expect(shutdownCountAfterSessions).toBe(1);

        // Reopen then close only the session (device remains booted with zero sessions):
        // shutdown must still power off the device instead of silently no-oping.
        const reopened = yield* openClaim(service, threadId);
        yield* service.close({
          threadId,
          hostId: reopened.hostId,
          deviceId: reopened.deviceId,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(
          (yield* service.state).devices.some(
            (entry) => entry.id === reopened.deviceId && entry.booted,
          ),
        ).toBe(true);
        yield* service.shutdown({
          hostId: reopened.hostId,
          deviceId: reopened.deviceId,
          platform: reopened.platform,
        });
        expect(requests.filter((url) => url.endsWith("/shutdown")).length).toBe(
          shutdownCountAfterSessions + 1,
        );
        expect(
          (yield* service.state).devices.some(
            (entry) => entry.id === reopened.deviceId && entry.booted,
          ),
        ).toBe(false);

        // An SSH host reconnecting with an active session must fail and retain the session.
        connection.kind = "ssh";
        const sshSession = yield* openClaim(service, threadId);
        connection.online = false;
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              service.shutdown({
                hostId: sshSession.hostId,
                deviceId: sshSession.deviceId,
                platform: sshSession.platform,
              }),
            ),
          ),
        ).toBe(true);
        expect((yield* service.state).sessions).toHaveLength(1);
        connection.online = true;
        yield* service.close({ threadId, shutdown: true });
        connection.kind = "local";

        // Failed shutdown must preserve all active sessions so previews stay open and retries work.
        const keptA = yield* openClaim(service, threadId);
        yield* openClaim(service, other, keptA.deviceId);
        connection.failShutdown = true;
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              service.shutdown({
                hostId: keptA.hostId,
                deviceId: keptA.deviceId,
                platform: keptA.platform,
              }),
            ),
          ),
        ).toBe(true);
        expect((yield* service.state).sessions).toHaveLength(2);
        connection.failShutdown = false;
        yield* service.shutdown({
          hostId: keptA.hostId,
          deviceId: keptA.deviceId,
          platform: keptA.platform,
        });
        expect((yield* service.state).sessions).toEqual([]);
      }),
  );

  it.effect("serializes shutdown against a concurrent open under lifecycleLock", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      const releasing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { service } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          onClose: Effect.gen(function* () {
            yield* Deferred.succeed(releasing, undefined);
            yield* Deferred.await(finish);
            return "ok" as const;
          }),
          onPlatformAvailability: Queue.offer(entered, undefined),
        },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const first = ThreadId.make("shutdown-race-a");
      const second = ThreadId.make("shutdown-race-b");
      const session = yield* openClaim(service, first);
      yield* Queue.take(entered);
      const shuttingDown = yield* service
        .shutdown({
          hostId: session.hostId,
          deviceId: session.deviceId,
          platform: session.platform,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(releasing);
      const opening = yield* openClaim(service, second).pipe(Effect.forkChild);
      yield* Queue.take(entered);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(shuttingDown);
      const opened = yield* Fiber.join(opening);
      expect((yield* service.state).sessions).toEqual([opened]);
    }),
  );

  it.effect(
    "rejects shutdown when device support is disabled even if the host is still ready",
    () =>
      Effect.gen(function* () {
        const { service, requests, settings } = yield* fixture();
        yield* service.configure({ enabled: true, agentAccessEnabled: true });
        const threadId = ThreadId.make("disabled-shutdown");
        const session = yield* openClaim(service, threadId);
        // Disable via settings directly so the host stays warm (`host.current` non-null).
        yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: false }));
        const shutdownRequestsBefore = requests.filter((url) => url.endsWith("/shutdown")).length;

        const exit = yield* Effect.exit(
          service.shutdown({
            hostId: session.hostId,
            deviceId: session.deviceId,
            platform: session.platform,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(requests.filter((url) => url.endsWith("/shutdown")).length).toBe(
          shutdownRequestsBefore,
        );
        expect((yield* service.state).sessions).toEqual([session]);
      }),
  );

  it.effect("publishes a reopened session only after the old claim is released and removed", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      const releasing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { service } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          onClose: Effect.gen(function* () {
            yield* Deferred.succeed(releasing, undefined);
            yield* Deferred.await(finish);
            return "ok" as const;
          }),
          onPlatformAvailability: Queue.offer(entered, undefined),
        },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("reopen");
      const session = yield* openClaim(service, threadId);
      yield* Queue.take(entered);
      const publications = yield* service.subscribe;
      const closing = yield* service.close({ threadId }).pipe(Effect.forkChild);
      yield* Deferred.await(releasing);
      const opening = yield* openClaim(service, threadId, session.deviceId).pipe(Effect.forkChild);
      yield* Queue.take(entered);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(closing);
      const reopened = yield* Fiber.join(opening);
      const published = (yield* PubSub.takeAll(publications))
        .map(({ sessions }) =>
          sessions.includes(session) ? "old" : sessions.includes(reopened) ? "reopened" : "none",
        )
        .filter((label, index, labels) => label !== labels[index - 1]);
      expect(published).toEqual(["none", "reopened"]);
    }),
  );
});

describe("locating a device id across hosts", () => {
  const threadId = ThreadId.make("thread-locate");
  const thisMachine = { id: LOCAL_DEVICE_HOST_ID, label: "This machine" };
  const macMini = { id: "mac-mini", label: "Mac Mini" };
  const listingHost = (
    host: { readonly id: string; readonly label: string },
    ids: ReadonlyArray<string>,
  ): DeviceHost.DeviceHost["Service"] => {
    const devices = ids.map((id) => ({
      id,
      name: id,
      platform: id.startsWith("Pixel") ? ("android" as const) : ("ios" as const),
      version: "test",
      booted: true,
      physical: false,
    }));
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        list: Effect.succeed({ devices, detail: undefined }),
        boot: (device) => Effect.succeed(device.id),
        attach: () => Effect.void,
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      // Opening an emulator checks its host for ffmpeg's H.264 encoder.
      run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return {
      ...host,
      summary: Effect.succeed({
        ...host,
        kind: host.id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
        platforms: [
          { platform: "ios", available: true },
          { platform: "android", available: true },
        ],
        hubInstalled: true,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
  };
  // An Android AVD name, like Pixel_10 here, can exist on two hosts.
  const withTwoHosts = <A, E>(
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const service = yield* DeviceService.makeWithHosts(
        new Map([
          [thisMachine.id, listingHost(thisMachine, ["Pixel_10"])],
          [macMini.id, listingHost(macMini, ["MAC-UDID", "Pixel_10"])],
        ]),
      ).pipe(Effect.provide(NodeCrypto.layer));
      yield* service.list;
      return yield* test(service);
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true })), Effect.scoped);
  const open = (
    service: DeviceService.DeviceService["Service"],
    hostId: string,
    deviceId: string,
    thread = threadId,
  ) =>
    service.open({
      threadId: thread,
      hostId,
      deviceId: DeviceId.make(deviceId),
      platform: deviceId.startsWith("Pixel") ? "android" : "ios",
    });

  it.effect("finds a device id that exists only on another host", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const located = yield* service.locateDevice({ deviceId: DeviceId.make("MAC-UDID") });
        expect(Option.getOrUndefined(located)).toMatchObject({
          hostId: "mac-mini",
          id: "MAC-UDID",
        });
      }),
    ),
  );

  it.effect("refuses a device id that exists on two hosts and names both", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const error = yield* service
          .locateDevice({ deviceId: DeviceId.make("Pixel_10") })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceHostAmbiguousError", deviceId: "Pixel_10" });
        expect(error.hosts).toHaveLength(2);
        expect(error.hosts).toEqual(expect.arrayContaining([thisMachine, macMini]));
      }),
    ),
  );

  it.effect("keeps an explicit hostId and says which host has the device", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const error = yield* service
          .locateDevice({ deviceId: DeviceId.make("MAC-UDID"), hostId: LOCAL_DEVICE_HOST_ID })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceOnOtherHostError",
          deviceId: "MAC-UDID",
          host: thisMachine,
          hosts: [macMini],
        });
        const onMac = yield* service.locateDevice({
          deviceId: DeviceId.make("Pixel_10"),
          hostId: "mac-mini",
        });
        expect(Option.getOrUndefined(onMac)).toMatchObject({ hostId: "mac-mini", id: "Pixel_10" });
      }),
    ),
  );

  it.effect("finds nothing for a device id that no host lists", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const deviceId = DeviceId.make("Pixel_9");
        expect(yield* service.locateDevice({ deviceId })).toEqual(Option.none());
        expect(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })).toEqual(
          Option.none(),
        );
        expect(yield* service.locateDevice({ deviceId, hostId: "unknown-host" })).toEqual(
          Option.none(),
        );
      }),
    ),
  );

  it.effect("finds an open device by id on whichever host it is on", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        yield* open(service, "mac-mini", "MAC-UDID");
        const deviceId = DeviceId.make("MAC-UDID");
        expect(
          Option.getOrUndefined(yield* service.locateSession({ threadId, deviceId })),
        ).toMatchObject({ threadId, hostId: "mac-mini", deviceId });
        const error = yield* service
          .locateSession({ threadId, deviceId, hostId: LOCAL_DEVICE_HOST_ID })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceOnOtherHostError",
          host: thisMachine,
          hosts: [macMini],
        });
      }),
    ),
  );

  it.effect("refuses an id open on two hosts unless the hostId picks one", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        yield* open(service, LOCAL_DEVICE_HOST_ID, "Pixel_10");
        yield* open(service, "mac-mini", "Pixel_10");
        const deviceId = DeviceId.make("Pixel_10");
        const error = yield* service.locateSession({ threadId, deviceId }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceHostAmbiguousError", deviceId });
        expect(error.hosts).toEqual(expect.arrayContaining([thisMachine, macMini]));
        const onMac = yield* service.locateSession({ threadId, deviceId, hostId: "mac-mini" });
        expect(Option.getOrUndefined(onMac)).toMatchObject({ hostId: "mac-mini", deviceId });
      }),
    ),
  );

  it.effect("finds no session for a device this thread has not opened", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const deviceId = DeviceId.make("MAC-UDID");
        expect(yield* service.locateSession({ threadId, deviceId })).toEqual(Option.none());
        yield* open(service, "mac-mini", "MAC-UDID", ThreadId.make("thread-other"));
        expect(yield* service.locateSession({ threadId, deviceId })).toEqual(Option.none());
        expect(
          yield* service.locateSession({ threadId, deviceId, hostId: LOCAL_DEVICE_HOST_ID }),
        ).toEqual(Option.none());
      }),
    ),
  );
});

describe("local hub supervision", () => {
  it.effect("restarts only while sessions or proxy streams are active and resets idle status", () =>
    Effect.gen(function* () {
      const { service, connection, devices, supervisionRef } = yield* fixture();
      devices.push({
        id: DeviceId.make("IOS-1"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      const supervision = yield* Ref.get(supervisionRef);
      expect(supervision).not.toBeNull();

      yield* service.configure({ enabled: true, onboardingCompleted: true });
      expect((yield* service.state).hostStatus).toBe("ready");
      expect(yield* supervision!.shouldRestartHub).toBe(false);

      // Active proxy stream marks the host active until its scope closes.
      const proxyScope = yield* Scope.make();
      yield* service.trackProxyActivity!(LOCAL_DEVICE_HOST_ID).pipe(
        Effect.provideService(Scope.Scope, proxyScope),
      );
      expect(yield* supervision!.shouldRestartHub).toBe(true);
      yield* Scope.close(proxyScope, Exit.void);
      expect(yield* supervision!.shouldRestartHub).toBe(false);

      // An open device session marks the host active until closed.
      yield* service.open({
        threadId: ThreadId.make("thread-supervision"),
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: DeviceId.make("IOS-1"),
        platform: "ios",
      });
      expect(yield* supervision!.shouldRestartHub).toBe(true);
      yield* service.close({
        threadId: ThreadId.make("thread-supervision"),
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: DeviceId.make("IOS-1"),
      });
      expect(yield* supervision!.shouldRestartHub).toBe(false);

      // Idle exit transitions host status back to idle only once the host is offline.
      yield* supervision!.onHubIdle;
      expect((yield* service.state).hostStatus).toBe("ready");
      connection.online = false;
      yield* supervision!.onHubIdle;
      expect((yield* service.state).hostStatus).toBe("idle");
      expect((yield* service.state).hostStatuses[LOCAL_DEVICE_HOST_ID]).toEqual({ status: "idle" });

      // Never overwrites disabled when device support is off.
      yield* service.configure({ enabled: false });
      expect((yield* service.state).hostStatus).toBe("disabled");
      yield* supervision!.onHubIdle;
      expect((yield* service.state).hostStatus).toBe("disabled");
    }).pipe(Effect.scoped),
  );
});

describe("device auto-shutdown lifecycle", () => {
  const now = DateTime.makeUnsafe("2026-12-25T06:00:00.000Z");
  let nextEventSeq = 0;

  const makeThreadEvent = (
    type: "thread.settled" | "thread.archived" | "thread.deleted",
    threadId: ThreadId,
  ): OrchestrationV2DomainEvent =>
    ({
      id: EventId.make(`evt-${++nextEventSeq}`),
      threadId,
      occurredAt: now,
      type,
      payload: { id: threadId },
    }) as unknown as OrchestrationV2DomainEvent;

  const makeRunEvent = (
    type: "run.created" | "run.updated",
    threadId: ThreadId,
    status: OrchestrationV2RunStatus,
  ): OrchestrationV2DomainEvent =>
    ({
      id: EventId.make(`evt-${++nextEventSeq}`),
      threadId,
      runId: RunId.make(`run-${nextEventSeq}`),
      occurredAt: now,
      type,
      payload: {
        id: RunId.make(`run-${nextEventSeq}`),
        threadId,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { provider: "codex", model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg-${nextEventSeq}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    }) as unknown as OrchestrationV2DomainEvent;

  const makeShell = (
    threadId: ThreadId,
    overrides: Partial<
      Pick<
        OrchestrationV2ThreadShell,
        "activeRunId" | "activityRunStatus" | "archivedAt" | "deletedAt" | "settledOverride"
      >
    > = {},
  ): OrchestrationV2ThreadShell =>
    ({
      id: threadId,
      projectId: ProjectId.make("project-1"),
      activeRunId: null,
      activityRunStatus: null,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      ...overrides,
    }) as unknown as OrchestrationV2ThreadShell;

  const setupLifecycle = (
    options: {
      readonly idleGrace?: Duration.Input;
      readonly onShutdown?: Effect.Effect<void>;
      readonly onAttach?: Effect.Effect<void>;
      readonly onBoot?: Effect.Effect<void>;
    } = {},
  ) =>
    Effect.gen(function* () {
      const env = yield* fixture(
        options.onBoot ?? Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        {
          ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
          ...(options.onAttach ? { onAttach: options.onAttach } : {}),
        },
      );
      const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
      const orchestrator = {
        streamDomainEvents: Stream.unwrap(
          PubSub.subscribe(domainEvents).pipe(Effect.map(Stream.fromSubscription)),
        ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.succeed(shells.has(threadId) ? shells.get(threadId)! : makeShell(threadId)),
      } as unknown as Orchestrator.OrchestratorV2["Service"];

      const lifecycleScope = yield* Scope.make();
      const lifecycle = yield* DeviceAutoShutdown.make({
        idleGrace: options.idleGrace ?? Duration.minutes(5),
      }).pipe(
        Effect.provideService(DeviceService.DeviceService, env.service),
        Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
      );
      yield* lifecycle.start().pipe(Effect.provideService(Scope.Scope, lifecycleScope));
      // Allow the forked domain-event subscription fiber to register on the PubSub.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const emit = (event: OrchestrationV2DomainEvent) =>
        PubSub.publish(domainEvents, event).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(Effect.yieldNow),
        );

      const shutdownCount = () => env.requests.filter((url) => url.endsWith("/shutdown")).length;

      return { ...env, emit, shells, lifecycleScope, shutdownCount };
    });

  it.effect.each(["thread.settled", "thread.archived", "thread.deleted"] as const)(
    "releases sessions and shuts down unused virtual simulators on %s even when viewed or shutdown fails",
    (eventType) =>
      Effect.gen(function* () {
        const { service, devices, connection, emit, lifecycleScope, shutdownCount } =
          yield* setupLifecycle();
        const simId = DeviceId.make("IOS-SIM-CLOSE");
        const sim2Id = DeviceId.make("IOS-SIM-FAIL");
        devices.push(
          {
            id: simId,
            name: "iPhone Duo",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: false,
          },
          {
            id: sim2Id,
            name: "iPhone 17",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: false,
          },
        );
        yield* service.configure({ enabled: true });

        const thread1 = ThreadId.make(`thread-${eventType}-1`);
        yield* service.open({
          threadId: thread1,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });

        // Explicit settle/archive/delete must reclaim even if a proxy stream is still open.
        const proxyScope = yield* Scope.make();
        yield* service.trackProxyActivity!(LOCAL_DEVICE_HOST_ID, simId).pipe(
          Effect.provideService(Scope.Scope, proxyScope),
        );

        yield* emit(makeThreadEvent(eventType, thread1));
        expect(yield* service.sessionsForThread(thread1)).toEqual([]);
        expect(shutdownCount()).toBe(1);
        expect((yield* service.state).devices.find((d) => d.id === simId)?.booted).toBe(false);

        // Shutdown failure logs warning only and still removes the session without blocking further events.
        connection.failShutdown = true;
        const thread2 = ThreadId.make(`thread-${eventType}-2`);
        yield* service.open({
          threadId: thread2,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: sim2Id,
          platform: "ios",
        });
        yield* emit(makeThreadEvent(eventType, thread2));
        expect(yield* service.sessionsForThread(thread2)).toEqual([]);
        expect(shutdownCount()).toBe(2);

        yield* Scope.close(proxyScope, Exit.void);
        yield* Scope.close(lifecycleScope, Exit.void);
      }),
  );

  it.effect("keeps a shared simulator running until the last thread holding it closes", () =>
    Effect.gen(function* () {
      const { service, devices, emit, lifecycleScope, shutdownCount } = yield* setupLifecycle();
      const simId = DeviceId.make("IOS-SHARED");
      devices.push({
        id: simId,
        name: "iPhone Duo",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      yield* service.configure({ enabled: true });

      const threadA = ThreadId.make("thread-shared-a");
      const threadB = ThreadId.make("thread-shared-b");
      yield* service.open({
        threadId: threadA,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: simId,
        platform: "ios",
      });
      yield* service.open({
        threadId: threadB,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: simId,
        platform: "ios",
      });

      yield* emit(makeThreadEvent("thread.settled", threadA));
      expect(yield* service.sessionsForThread(threadA)).toEqual([]);
      expect(yield* service.sessionsForThread(threadB)).toHaveLength(1);
      expect(shutdownCount()).toBe(0);
      expect((yield* service.state).devices.find((d) => d.id === simId)?.booted).toBe(true);

      yield* emit(makeThreadEvent("thread.archived", threadB));
      expect(yield* service.sessionsForThread(threadB)).toEqual([]);
      expect(shutdownCount()).toBe(1);
      expect((yield* service.state).devices.find((d) => d.id === simId)?.booted).toBe(false);

      yield* Scope.close(lifecycleScope, Exit.void);
    }),
  );

  it.effect("never shuts down physical devices when a thread closes or idles out", () =>
    Effect.gen(function* () {
      const { service, devices, emit, lifecycleScope, shutdownCount } = yield* setupLifecycle({
        idleGrace: Duration.minutes(5),
      });
      const phoneId = DeviceId.make("PHYSICAL-IPHONE");
      devices.push({
        id: phoneId,
        name: "My iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: true,
      });
      yield* service.configure({ enabled: true });

      const thread1 = ThreadId.make("thread-physical-settle");
      yield* service.open({
        threadId: thread1,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: phoneId,
        platform: "ios",
      });
      yield* emit(makeThreadEvent("thread.settled", thread1));
      expect(yield* service.sessionsForThread(thread1)).toEqual([]);
      expect(shutdownCount()).toBe(0);
      expect((yield* service.state).devices.find((d) => d.id === phoneId)?.booted).toBe(true);

      const thread2 = ThreadId.make("thread-physical-idle");
      yield* service.open({
        threadId: thread2,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: phoneId,
        platform: "ios",
      });
      yield* emit(makeRunEvent("run.updated", thread2, "completed"));
      yield* TestClock.adjust(Duration.minutes(5));
      yield* Effect.yieldNow;
      expect(yield* service.sessionsForThread(thread2)).toEqual([]);
      expect(shutdownCount()).toBe(0);

      yield* Scope.close(lifecycleScope, Exit.void);
    }),
  );

  it.effect(
    "shuts down idle simulators after the grace window, cancels on new run or reopen, defers while viewed, and cleans up timers on scope exit",
    () =>
      Effect.gen(function* () {
        const { service, devices, emit, lifecycleScope, shutdownCount } = yield* setupLifecycle({
          idleGrace: Duration.minutes(5),
        });
        const simId = DeviceId.make("IOS-IDLE");
        devices.push({
          id: simId,
          name: "iPhone Duo",
          platform: "ios",
          version: "iOS 26",
          booted: true,
          physical: false,
        });
        yield* service.configure({ enabled: true });

        const threadId = ThreadId.make("thread-idle");
        yield* service.open({
          threadId,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });

        // 1. New run during grace cancels shutdown.
        yield* emit(makeRunEvent("run.updated", threadId, "completed"));
        yield* TestClock.adjust(Duration.minutes(3));
        yield* emit(makeRunEvent("run.created", threadId, "running"));
        yield* TestClock.adjust(Duration.minutes(10));
        expect(yield* service.sessionsForThread(threadId)).toHaveLength(1);
        expect(shutdownCount()).toBe(0);

        // 2. Reopening the device during grace cancels shutdown.
        yield* emit(makeRunEvent("run.updated", threadId, "failed"));
        yield* TestClock.adjust(Duration.minutes(2));
        yield* service.open({
          threadId,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.minutes(10));
        expect(yield* service.sessionsForThread(threadId)).toHaveLength(1);
        expect(shutdownCount()).toBe(0);

        // 3. Active proxy view defers idle shutdown until viewer disconnects, then shuts down after grace.
        const proxyScope = yield* Scope.make();
        yield* service.trackProxyActivity!(LOCAL_DEVICE_HOST_ID, simId).pipe(
          Effect.provideService(Scope.Scope, proxyScope),
        );
        yield* emit(makeRunEvent("run.updated", threadId, "interrupted"));
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Effect.yieldNow;
        expect(yield* service.sessionsForThread(threadId)).toHaveLength(1);
        expect(shutdownCount()).toBe(0);

        yield* Scope.close(proxyScope, Exit.void);
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Effect.yieldNow;
        expect(yield* service.sessionsForThread(threadId)).toEqual([]);
        expect(shutdownCount()).toBe(1);
        expect((yield* service.state).devices.find((d) => d.id === simId)?.booted).toBe(false);

        // 4. Closing lifecycle scope interrupts pending timers without triggering late shutdowns.
        yield* service.open({
          threadId,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* emit(makeRunEvent("run.updated", threadId, "completed"));
        yield* Scope.close(lifecycleScope, Exit.void);
        yield* TestClock.adjust(Duration.minutes(10));
        yield* Effect.yieldNow;
        expect(yield* service.sessionsForThread(threadId)).toHaveLength(1);
        expect(shutdownCount()).toBe(1);
      }),
  );

  it.effect(
    "serializes concurrent auto-shutdown and device open without powering off an opening simulator",
    () =>
      Effect.gen(function* () {
        // Case A: Thread B is mid-attach when Thread A auto-releases; Thread A must skip shutdown.
        const attachStarted = yield* Deferred.make<void>();
        const releaseAttach = yield* Deferred.make<void>();
        let gateAttach = false;
        const caseA = yield* fixture(Effect.void, undefined, false, undefined, false, undefined, {
          onAttach: Effect.suspend(() =>
            gateAttach
              ? Deferred.succeed(attachStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseAttach)),
                )
              : Effect.void,
          ),
        });
        const simA = DeviceId.make("IOS-RACE-A");
        caseA.devices.push({
          id: simA,
          name: "iPhone Duo",
          platform: "ios",
          version: "iOS 26",
          booted: true,
          physical: false,
        });
        yield* caseA.service.configure({ enabled: true });
        const threadA1 = ThreadId.make("thread-race-a1");
        const threadA2 = ThreadId.make("thread-race-a2");
        yield* caseA.service.open({
          threadId: threadA1,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simA,
          platform: "ios",
        });

        gateAttach = true;
        const openingB = yield* caseA.service
          .open({
            threadId: threadA2,
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: simA,
            platform: "ios",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(attachStarted);

        const releasedA = yield* caseA.service.releaseThreadSessions({ threadId: threadA1 });
        expect(releasedA).toEqual({ releasedCount: 1, deferredByProxy: false });
        expect(caseA.requests.filter((url) => url.endsWith("/shutdown"))).toHaveLength(0);

        yield* Deferred.succeed(releaseAttach, undefined);
        const sessionB = yield* Fiber.join(openingB);
        expect(sessionB.deviceId).toBe(simA);
        expect(yield* caseA.service.sessionsForThread(threadA1)).toEqual([]);
        expect(yield* caseA.service.sessionsForThread(threadA2)).toHaveLength(1);

        // Case B: Thread A starts shutting down first; concurrent open by Thread B waits for
        // lifecycleLock, sees booted=false, and re-boots cleanly.
        const shutdownStarted = yield* Deferred.make<void>();
        const releaseShutdown = yield* Deferred.make<void>();
        const caseB = yield* fixture(Effect.void, undefined, false, undefined, false, undefined, {
          onShutdown: Deferred.succeed(shutdownStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseShutdown)),
          ),
        });
        const simB = DeviceId.make("IOS-RACE-B");
        caseB.devices.push({
          id: simB,
          name: "iPhone Duo",
          platform: "ios",
          version: "iOS 26",
          booted: true,
          physical: false,
        });
        yield* caseB.service.configure({ enabled: true });
        const threadB1 = ThreadId.make("thread-race-b1");
        const threadB2 = ThreadId.make("thread-race-b2");
        yield* caseB.service.open({
          threadId: threadB1,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simB,
          platform: "ios",
        });

        const releasingB1 = yield* caseB.service
          .releaseThreadSessions({ threadId: threadB1 })
          .pipe(Effect.forkChild);
        yield* Deferred.await(shutdownStarted);

        const reopeningB2 = yield* caseB.service
          .open({
            threadId: threadB2,
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: simB,
            platform: "ios",
          })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseShutdown, undefined);
        yield* Fiber.join(releasingB1);
        const sessionB2 = yield* Fiber.join(reopeningB2);
        expect(sessionB2.deviceId).toBe(simB);
        expect(caseB.requests.filter((url) => url.endsWith("/shutdown"))).toHaveLength(1);
        expect(caseB.requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
        expect((yield* caseB.service.state).devices.find((d) => d.id === simB)?.booted).toBe(true);
        expect(yield* caseB.service.sessionsForThread(threadB2)).toHaveLength(1);
      }),
  );

  it.effect(
    "close({ shutdownIfUnused: true }) serializes against concurrent opens, preserves shared sessions in both orders, and skips physical/missing devices while returning unshared Simlock leases",
    () =>
      Effect.gen(function* () {
        // 1. A/B race & both close orders on a virtual simulator
        const { service, devices, requests, settings } = yield* fixture();
        const simId = DeviceId.make("IOS-CLOSE-IF-UNUSED");
        const phoneId = DeviceId.make("PHYSICAL-CLOSE-IF-UNUSED");
        const unpluggedId = DeviceId.make("UNPLUGGED-CLOSE-IF-UNUSED");
        devices.push(
          {
            id: simId,
            name: "iPhone Duo",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: false,
          },
          {
            id: phoneId,
            name: "My iPhone",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: true,
          },
          {
            id: unpluggedId,
            name: "Unplugged iPhone",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: true,
          },
        );
        yield* service.configure({ enabled: true });

        const threadA = ThreadId.make("thread-unused-a");
        const threadB = ThreadId.make("thread-unused-b");
        const shutdownCount = () => requests.filter((url) => url.endsWith("/shutdown")).length;

        // Order 1: A opens, B joins before A's close runs -> A's shutdownIfUnused leaves B alive
        yield* service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* service.open({
          threadId: threadB,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions.map((s) => s.threadId)).toEqual([threadB]);
        expect(shutdownCount()).toBe(0);
        // B closes last -> shuts down
        yield* service.close({
          threadId: threadB,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(shutdownCount()).toBe(1);

        // Order 2: B closes first, then A closes last
        yield* service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* service.open({
          threadId: threadB,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* service.close({
          threadId: threadB,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions.map((s) => s.threadId)).toEqual([threadA]);
        expect(shutdownCount()).toBe(1);
        yield* service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(shutdownCount()).toBe(2);

        // Physical device -> never shuts down even when sole holder
        yield* service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: phoneId,
          platform: "ios",
        });
        yield* service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: phoneId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(shutdownCount()).toBe(2);

        // Device disappears from listing (unplugged phone / transient listing miss) -> retains session then closes without shutdown
        yield* service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: unpluggedId,
          platform: "ios",
        });
        const unpluggedIndex = devices.findIndex((d) => d.id === unpluggedId);
        devices.splice(unpluggedIndex, 1);
        yield* service.list;
        expect((yield* service.state).sessions.map((s) => s.deviceId)).toEqual([unpluggedId]);
        expect((yield* service.state).devices.find((d) => d.id === unpluggedId)).toBeUndefined();
        yield* service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: unpluggedId,
          shutdownIfUnused: true,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(shutdownCount()).toBe(2);

        // Warm host with enableDeviceSupport directly disabled: shutdownIfUnused rejects before
        // releasing when it would power off, while regular close({ shutdown: false }) still works.
        const disabledSession = yield* service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          platform: "ios",
        });
        yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: false }));
        const disabledExit = yield* Effect.exit(
          service.close({
            threadId: threadA,
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: simId,
            shutdownIfUnused: true,
          }),
        );
        expect(Exit.isFailure(disabledExit)).toBe(true);
        expect((yield* service.state).sessions).toEqual([disabledSession]);
        expect(shutdownCount()).toBe(2);
        yield* service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simId,
          shutdown: false,
        });
        expect((yield* service.state).sessions).toEqual([]);
        expect(shutdownCount()).toBe(2);
        yield* Ref.update(settings, (current) => ({ ...current, enableDeviceSupport: true }));

        // 2. Concurrent in-flight open by B blocks shutdown while A closes with shutdownIfUnused
        const simRace = DeviceId.make("IOS-CLOSE-RACE");
        const attachStarted2 = yield* Deferred.make<void>();
        const releaseAttach2 = yield* Deferred.make<void>();
        let gateAttach = false;
        const race2 = yield* fixture(Effect.void, undefined, false, undefined, false, undefined, {
          onAttach: Effect.suspend(() =>
            gateAttach
              ? Deferred.succeed(attachStarted2, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseAttach2)),
                )
              : Effect.void,
          ),
        });
        race2.devices.push({
          id: simRace,
          name: "iPhone Duo",
          platform: "ios",
          version: "iOS 26",
          booted: true,
          physical: false,
        });
        yield* race2.service.configure({ enabled: true });
        yield* race2.service.open({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simRace,
          platform: "ios",
        });
        gateAttach = true;
        // B opens now-booted device -> pauses in attach while holding openingDevices
        const openingB = yield* race2.service
          .open({
            threadId: threadB,
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: simRace,
            platform: "ios",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(attachStarted2);
        yield* race2.service.close({
          threadId: threadA,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: simRace,
          shutdownIfUnused: true,
        });
        expect(race2.requests.filter((url) => url.endsWith("/shutdown"))).toHaveLength(0);
        yield* Deferred.succeed(releaseAttach2, undefined);
        yield* Fiber.join(openingB);
        expect((yield* race2.service.state).sessions.map((s) => s.threadId)).toEqual([threadB]);

        // 3. Simlock host: shared close keeps lease alive, last holder returns lease to pool
        const simlockHostId = DeviceHostId.make("simlock-pool");
        const leaseId = DeviceId.make("lease-1");
        let simlockShutdowns = 0;
        let simlockDevices: Array<DeviceHost.HostDevice> = [
          {
            id: leaseId,
            name: "iPhone Duo",
            platform: "ios",
            version: "iOS 26",
            booted: true,
            physical: false,
          },
        ];
        const simlockReady: DeviceHost.DeviceHostReady = {
          nodePath: process.execPath,
          hub: { origin: "http://simlock.test" },
          devices: {
            list: Effect.sync(() => ({ devices: simlockDevices, detail: undefined })),
            boot: (device) => Effect.succeed(device.id),
            attach: () => Effect.void,
            shutdown: () =>
              Effect.sync(() => {
                simlockShutdowns += 1;
                simlockDevices = [];
              }),
            screenshot: () => Effect.succeed(new Uint8Array()),
          },
          run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
          helpers: { serveSimAxSettings: null, serveSimCli: null },
        };
        const simlockHost: DeviceHost.DeviceHost["Service"] = {
          id: simlockHostId,
          label: "Simlock Pool",
          summary: Effect.succeed({
            id: simlockHostId,
            label: "Simlock Pool",
            kind: "simlock",
            platforms: [{ platform: "ios", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => Effect.succeed(simlockReady),
          ensureAgentReady: () => Effect.die("unused"),
          current: Effect.succeed(simlockReady),
          stopAgent: Effect.void,
          stop: Effect.void,
        };
        const simlockService = yield* DeviceService.makeWithHosts(
          new Map([[simlockHostId, simlockHost]]),
        ).pipe(
          Effect.provide(
            Layer.merge(NodeCrypto.layer, ServerSettings.layerTest({ enableDeviceSupport: true })),
          ),
        );
        yield* simlockService.open({
          threadId: threadA,
          hostId: simlockHostId,
          deviceId: leaseId,
          platform: "ios",
        });
        yield* simlockService.open({
          threadId: threadB,
          hostId: simlockHostId,
          deviceId: leaseId,
          platform: "ios",
        });
        yield* simlockService.close({
          threadId: threadA,
          hostId: simlockHostId,
          deviceId: leaseId,
          shutdownIfUnused: true,
        });
        expect(simlockShutdowns).toBe(0);
        expect((yield* simlockService.state).sessions.map((s) => s.threadId)).toEqual([threadB]);
        yield* simlockService.close({
          threadId: threadB,
          hostId: simlockHostId,
          deviceId: leaseId,
          shutdownIfUnused: true,
        });
        expect(simlockShutdowns).toBe(1);
        expect((yield* simlockService.state).sessions).toEqual([]);
      }),
  );
});
