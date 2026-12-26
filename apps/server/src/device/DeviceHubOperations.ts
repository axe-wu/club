import {
  DeviceBootError,
  type DeviceHostId,
  DeviceOperationError,
  type DevicePlatform,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { DeviceHostReady, DeviceOperations, HostDevice } from "./DeviceHost.ts";

const BOOT_TIMEOUT = Duration.minutes(3);
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
// Let the hub's 30 s simctl timeout report its cause first.
const LIST_TIMEOUT_SECONDS = 40;
// expo-device-hub 0.19.1 reports a failed simulator listing only as text; its error ids are hashes.
const SIMULATOR_LIST_FAILED =
  /^\[apple-utils\] (?:Failed to (?:run `xcrun simctl list devices|parse JSON output:|list devices:)|`xcrun simctl list devices --json` did not respond within )/;
// The hub passes numeric display IDs that Xcode 26 rejects; iOS 27 needs them for multiple displays.
// expo-device-hub 0.22.1 returns no Android devices when avdmanager fails, before it runs adb,
// and omits iOS simulators whose CoreSimulator device.plist lacks lastUsedAt/lastBootedAt
// (for example newly created simulators via `xcrun simctl create` that have never booted).
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";
const AVD_CONFIG_INI_FAILED = "[android-utils] Failed to read config.ini for ";
const ENOENT_PATTERN = /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"]|\bENOENT\b)/;
const EMULATOR_PORT_ALLOC_FAILED = "Failed to allocate an emulator port";
const EMULATOR_PORT_MIN = 5554;
const EMULATOR_PORT_MAX = 5682;
const FALLBACK_BOOT_POLL_MS = 500;
const DETACHED_EMULATOR_SPAWN_SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [avdName, port] = process.argv.slice(1);
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const bin = process.platform === "win32" ? "emulator.exe" : "emulator";
const sdkEmulator = sdk ? path.join(sdk, "emulator", bin) : "";
const emulator = sdkEmulator && fs.existsSync(sdkEmulator) ? sdkEmulator : bin;
const extra = (process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS || "")
  .match(/(?:[^\\s"']+|"[^"]*"|'[^']*')+/g)
  ?.map((token) => token.replace(/^(['"])(.*)\\1$/, "$2")) ?? [];
const args = ["-avd", avdName, "-no-audio", "-no-window", "-no-metrics", "-gpu", "auto", "-no-boot-anim", "-port", String(port), ...extra];
const child = spawn(emulator, args, { detached: true, stdio: "ignore" });
child.once("error", (error) => { console.error(error.message || String(error)); process.exit(1); });
child.once("spawn", () => { child.unref(); console.log(JSON.stringify({ pid: child.pid ?? null })); process.exit(0); });
`;
const SIM_RUNTIME_PREFIX = "com.apple.CoreSimulator.SimRuntime.";
const SIMCTL_LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GETPROP_LINE = /^\[([^\]]+)\]: \[(.*)\]$/;
const runsOnXcode26Runtime = (version: string) => Number(/^iOS (\d+)/.exec(version)?.[1]) <= 26;
const DEFAULT_DISPLAY_SCREENSHOT = `f=$(mktemp -t t3-screenshot) || exit 1
trap 'rm -f "$f"' 0
xcrun simctl io "$1" screenshot --type=png "$f" >/dev/null && base64 -i "$f"`;

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const SimctlDevice = Schema.Struct({
  udid: Schema.String,
  name: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  isAvailable: Schema.optional(Schema.Boolean),
});
const decodeDetachedSpawn = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.NullOr(Schema.Int) })),
);
const decodeSimctlDeviceList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(Schema.String, Schema.Array(SimctlDevice)),
    }),
  ),
);

const parseIosRuntimeVersion = (runtimeIdentifier: string): string | null => {
  const runtimeName = runtimeIdentifier.startsWith(SIM_RUNTIME_PREFIX)
    ? runtimeIdentifier.slice(SIM_RUNTIME_PREFIX.length)
    : runtimeIdentifier;
  const separator = runtimeName.indexOf("-");
  if (separator < 1 || runtimeName.slice(0, separator) !== "iOS") return null;
  const osVersion = runtimeName.slice(separator + 1).replaceAll("-", ".");
  return osVersion ? `iOS ${osVersion}` : "iOS";
};

const parseSimctlIosSimulators = (stdout: string): Option.Option<ReadonlyArray<HostDevice>> => {
  const decoded = decodeSimctlDeviceList(stdout);
  if (Option.isNone(decoded)) return Option.none();
  const simulators: Array<HostDevice> = [];
  for (const [runtimeIdentifier, entries] of Object.entries(decoded.value.devices)) {
    const version = parseIosRuntimeVersion(runtimeIdentifier);
    if (version === null) continue;
    for (const entry of entries) {
      const id = entry.udid.trim();
      if (!id || entry.isAvailable !== true) continue;
      simulators.push({
        id,
        name: entry.name?.trim() || "Simulator",
        platform: "ios",
        version,
        booted: entry.state?.toLowerCase() === "booted",
        physical: false,
      });
    }
  }
  return Option.some(simulators);
};

// Hub diagnostics can carry a whole stderr dump.
const boundDiagnostics = (text: string) =>
  text.length > 2_000 ? `${text.slice(0, 1_999)}…` : text;

// The hub's `error` is a util.inspect of Node's exec error; the stack and the
// inspected fields follow the first frame, so keep the lines before it.
const errorHead = (error: string) => {
  const lines = error.split(/\r?\n/);
  const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame))
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
};

const vendorPrefix = (platform: DevicePlatform) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

export interface LocalAndroidAvdInspection {
  readonly valid: ReadonlyMap<string, { readonly version: string }>;
  readonly invalid: ReadonlySet<string>;
}

export interface AndroidFallbackBootCoordinator {
  readonly lock: Semaphore.Semaphore;
  readonly reservedPorts: Set<number>;
}

export const makeAndroidFallbackBootCoordinator = (): AndroidFallbackBootCoordinator => ({
  lock: Semaphore.makeUnsafe(1),
  reservedPorts: new Set<number>(),
});

/** Device operations for a host that runs expo-device-hub at `origin`. */
export const makeDeviceHubOperations = (options: {
  readonly hostId: DeviceHostId;
  readonly origin: string;
  readonly http: HttpClient.HttpClient;
  readonly run: DeviceHostReady["run"];
  /** Node executable on the host, used for detached Android emulator boot fallback. */
  readonly nodePath?: string;
  /** Host-scoped lock/port tracker shared across DeviceOperations instances for the same host. */
  readonly fallbackBootCoordinator?: AndroidFallbackBootCoordinator;
  /** Gates listing never-booted simulators/AVDs, which the hub does not report until they boot. */
  readonly platformAvailable: (platform: DevicePlatform) => Effect.Effect<boolean>;
  /** False when the host uses the native `android` CLI without legacy `avdmanager`. */
  readonly androidAvdmanagerAvailable?: Effect.Effect<boolean>;
  /** Local AVD metadata used to skip stale empty `.avd` directories and enrich versions. */
  readonly inspectLocalAndroidAvds?: Effect.Effect<LocalAndroidAvdInspection | null>;
  /**
   * Optional on-demand refresh of cached AVD metadata (used by SSH hosts when `emulator -list-avds`
   * reports an AVD that is unknown or previously marked invalid, or when hub hits a stale config error).
   */
  readonly refreshLocalAndroidAvds?: Effect.Effect<LocalAndroidAvdInspection | null>;
}): DeviceOperations => {
  const { hostId, origin, run } = options;
  const nodePath = options.nodePath ?? process.execPath;
  const httpClient = options.http.pipe(HttpClient.withScope);
  const { lock: fallbackBootPortLock, reservedPorts: reservedFallbackPorts } =
    options.fallbackBootCoordinator ?? makeAndroidFallbackBootCoordinator();

  const fetchJson = Effect.fn("DeviceHubOperations.fetchJson")(function* <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) {
    return yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.scoped,
      );
  });

  const hubJson = <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
    operation: string,
    timeout: Duration.Input = Duration.seconds(15),
  ) =>
    fetchJson(request, schema).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "request_failed", cause }),
      ),
    );

  const postJson = (path: string, body: Record<string, string>, operation: string) =>
    HttpClientRequest.post(`${origin}${path}`).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
      ),
    );

  // Booting alone does not attach a serve-sim helper; the grid start does both
  // and is idempotent for a booted simulator.
  const attachIosStream = (udid: string, operation: string) =>
    postJson(`${vendorPrefix("ios")}/grid/api/start`, { udid }, operation).pipe(
      Effect.flatMap((request) => hubJson(request, HubActionResult, "attach stream", BOOT_TIMEOUT)),
    );

  const isStaleAvdConfigError = (error: {
    readonly message: string;
    readonly error?: string | undefined;
  }) => error.message.startsWith(AVD_CONFIG_INI_FAILED) && ENOENT_PATTERN.test(error.error ?? "");

  const parseAdbOnlineSerials = (stdout: string) =>
    stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap(([serial, state]) => (serial && state === "device" ? [serial] : []));

  const parseAdbAllSerials = (stdout: string) =>
    stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap(([serial, state]) =>
        serial && state && !serial.startsWith("*") && serial !== "List" ? [serial] : [],
      );

  const readRunningEmulatorAvdName = (serial: string) =>
    run("adb", ["-s", serial, "emu", "avd", "name"]).pipe(
      Effect.map((output) =>
        output.code === 0
          ? output.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line && line !== "OK" && !line.startsWith("KO"))
          : undefined,
      ),
    );

  // Mirrors the hub's own adb discovery for when it skips it.
  const listAdbDevices = Effect.gen(function* () {
    const listed = yield* run("adb", ["devices", "-l"]);
    if (listed.code !== 0) return undefined;
    const serials = parseAdbOnlineSerials(listed.stdout);
    return yield* Effect.forEach(serials, (serial) =>
      Effect.gen(function* () {
        const getprop = yield* run("adb", ["-s", serial, "shell", "getprop"]);
        const props = new Map(
          getprop.stdout.split(/\r?\n/).flatMap((line) => {
            const match = GETPROP_LINE.exec(line.trim());
            return match ? [[match[1]!, match[2]!] as const] : [];
          }),
        );
        const emulator = props.get("ro.kernel.qemu") === "1" || props.get("ro.boot.qemu") === "1";
        const avdName = emulator ? yield* readRunningEmulatorAvdName(serial) : undefined;
        const model = props.get("ro.product.model");
        const manufacturer = props.get("ro.product.manufacturer");
        const release = props.get("ro.build.version.release");
        return {
          id: serial,
          name: emulator
            ? (avdName ?? serial)
            : model
              ? [manufacturer, model].filter(Boolean).join(" ")
              : serial,
          platform: "android",
          version: release
            ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}`
            : "Android",
          booted: true,
          physical: !emulator,
        } satisfies HostDevice;
      }),
    );
  });

  /**
   * When `expo-device-hub` cannot allocate an emulator port because its internal `listDevices()`
   * failed on missing `avdmanager` or a stale AVD's missing `config.ini`, allocate a free even
   * emulator port directly via `adb devices`, spawn `emulator` detached, and wait for adb online.
   */
  const bootAndroidFallback = Effect.fn("DeviceHubOperations.bootAndroidFallback")(function* (
    device: HostDevice,
  ): Effect.fn.Return<string, DeviceBootError> {
    const allocation = yield* fallbackBootPortLock.withPermit(
      Effect.gen(function* () {
        const adbBefore = yield* run("adb", ["devices"]);
        if (adbBefore.code !== 0) {
          return yield* new DeviceBootError({
            hostId,
            deviceId: device.id,
            reason: "launch_failed",
            diagnostics: boundDiagnostics(
              adbBefore.stderr.trim() ||
                "Could not query adb devices to allocate an emulator port.",
            ),
            cause: adbBefore,
          });
        }
        const existingOnline = parseAdbOnlineSerials(adbBefore.stdout);
        for (const serial of existingOnline) {
          if (!serial.startsWith("emulator-")) continue;
          if ((yield* readRunningEmulatorAvdName(serial)) === device.name) {
            return { kind: "already_online" as const, serial };
          }
        }
        const usedPorts = new Set<number>(reservedFallbackPorts);
        for (const serial of parseAdbAllSerials(adbBefore.stdout)) {
          const match = /^emulator-(\d+)$/.exec(serial);
          if (match) usedPorts.add(Number(match[1]));
        }
        for (let port = EMULATOR_PORT_MIN; port <= EMULATOR_PORT_MAX; port += 2) {
          if (!usedPorts.has(port)) {
            reservedFallbackPorts.add(port);
            return { kind: "reserved" as const, port, serial: `emulator-${port}` };
          }
        }
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason: "launch_failed",
          diagnostics: "No free emulator console port available.",
          cause: "No free emulator console port available.",
        });
      }),
    );
    if (allocation.kind === "already_online") return allocation.serial;

    const { port, serial } = allocation;
    let spawnedPid: number | null = null;
    let handedOff = false;

    const cleanupIfUnclaimed = Effect.gen(function* () {
      reservedFallbackPorts.delete(port);
      if (handedOff || spawnedPid === null) return;
      yield* run(nodePath, ["-e", `try { process.kill(${spawnedPid}, "SIGTERM"); } catch {}`]).pipe(
        Effect.ignore,
      );
    });

    return yield* Effect.gen(function* () {
      const spawned = yield* run(nodePath, [
        "-e",
        DETACHED_EMULATOR_SPAWN_SCRIPT,
        device.name,
        String(port),
      ]);
      if (spawned.code !== 0) {
        const diagnostics = [spawned.stderr.trim(), spawned.stdout.trim()]
          .filter(Boolean)
          .join("\n");
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
            diagnostics,
          )
            ? "disk_space"
            : "launch_failed",
          ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
          cause: spawned,
        });
      }
      const decodedSpawn = decodeDetachedSpawn(spawned.stdout.trim());
      spawnedPid =
        Option.isSome(decodedSpawn) && decodedSpawn.value.pid !== null && decodedSpawn.value.pid > 0
          ? decodedSpawn.value.pid
          : null;

      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(BOOT_TIMEOUT);
      let pollCount = 0;
      while (true) {
        const check = yield* run("adb", ["devices"]);
        if (check.code === 0 && parseAdbOnlineSerials(check.stdout).includes(serial)) {
          const actualAvdName = yield* readRunningEmulatorAvdName(serial);
          if (actualAvdName === device.name) {
            handedOff = true;
            return serial;
          }
          if (actualAvdName !== undefined) {
            return yield* new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "launch_failed",
              diagnostics: `Port ${port} (${serial}) came online running "${actualAvdName}" instead of "${device.name}".`,
              cause: { expectedAvd: device.name, actualAvd: actualAvdName, serial },
            });
          }
          // `adb -s <serial> emu avd name` may briefly fail while the emulator console initializes;
          // keep polling until the running AVD identity is confirmed or the deadline expires.
        }
        if (spawnedPid !== null && pollCount > 0 && pollCount % 4 === 0) {
          const alive = yield* run(nodePath, [
            "-e",
            `try { process.kill(${spawnedPid}, 0); } catch { process.exit(1); }`,
          ]);
          if (alive.code !== 0) {
            return yield* new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "launch_failed",
              diagnostics: `The emulator process for "${device.name}" exited before coming online on ${serial}.`,
              cause: alive,
            });
          }
        }
        const remainingMs = deadline - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) {
          return yield* new DeviceBootError({
            hostId,
            deviceId: device.id,
            reason: "timeout",
            diagnostics: `Timed out waiting for "${device.name}" (${serial}) to come online.`,
            cause: "timeout",
          });
        }
        pollCount += 1;
        yield* Effect.sleep(Duration.millis(Math.min(FALLBACK_BOOT_POLL_MS, remainingMs)));
      }
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.sync(() => {
              reservedFallbackPorts.delete(port);
            })
          : cleanupIfUnclaimed,
      ),
    );
  });

  const list: DeviceOperations["list"] = Effect.gen(function* () {
    const listed = yield* fetchJson(
      HttpClientRequest.get(`${origin}/api/devices`),
      HubDeviceList,
    ).pipe(
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
      ),
      Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
    );
    if (Option.isNone(listed)) {
      return {
        devices: [],
        detail: `The device hub did not answer within ${LIST_TIMEOUT_SECONDS} seconds.`,
        incompletePlatforms: yield* Effect.filter(["ios", "android"] as const, (platform) =>
          options.platformAvailable(platform),
        ),
      };
    }
    const hubList = listed.value;
    const devices: Array<HostDevice> = [...hubList.simulators, ...hubList.emulators];
    const androidAvailable = yield* options.platformAvailable("android");
    const avdmanagerAvailable =
      androidAvailable && options.androidAvdmanagerAvailable
        ? yield* options.androidAvdmanagerAvailable
        : true;
    const hasStaleAvdError = Boolean(hubList.errors?.some(isStaleAvdConfigError));
    const hubSkippedAdb = Boolean(
      hubList.errors?.some(
        (error) => error.message.startsWith(AVDMANAGER_LIST_FAILED) || isStaleAvdConfigError(error),
      ),
    );
    const warnings = hubList.errors?.filter(
      (error) =>
        // The host summary already explains a missing Android SDK; the hub's failed probes are noise.
        !(!androidAvailable && error.message.startsWith("[android-utils] ")) &&
        // Hosts using the native `android` CLI without `avdmanager` fall back cleanly to adb + emulator.
        !(
          androidAvailable &&
          !avdmanagerAvailable &&
          error.message.startsWith(AVDMANAGER_LIST_FAILED)
        ) &&
        // Deleted AVDs can leave stale empty directories whose missing config.ini aborts hub listing.
        !isStaleAvdConfigError(error) &&
        // CoreSimulator can retain deleted devices; their optional usage timestamps are absent.
        !(
          error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") &&
          /\/CoreSimulator\/Devices\/[^/]+\/device\.plist:$/.test(error.message) &&
          /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"])/.test(error.error ?? "")
        ),
    );
    const details =
      warnings?.map((error) => {
        const head = errorHead(error.error ?? "");
        return boundDiagnostics(head ? `${error.message} ${head}` : error.message);
      }) ?? [];
    let androidDiscoveryIncomplete = false;
    if (androidAvailable) {
      if (hubSkippedAdb) {
        const adbDevices = yield* listAdbDevices;
        if (adbDevices === undefined) {
          androidDiscoveryIncomplete = true;
          details.push("Could not list Android devices (adb devices -l).");
        } else {
          devices.push(...adbDevices);
        }
      }
      const avds = yield* run("emulator", ["-list-avds"]);
      // Discovered devices stay listed; the AVDs that could not be listed are a warning.
      if (avds.code !== 0) {
        androidDiscoveryIncomplete = true;
        details.push(
          `Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`,
        );
      }
      const avdNames = (avds.code === 0 ? avds.stdout : "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      let localAvds = options.inspectLocalAndroidAvds
        ? yield* options.inspectLocalAndroidAvds
        : null;
      if (
        options.refreshLocalAndroidAvds &&
        localAvds !== null &&
        (avdNames.some((name) => localAvds!.invalid.has(name) || !localAvds!.valid.has(name)) ||
          (hasStaleAvdError && avdNames.length > 0))
      ) {
        localAvds = yield* options.refreshLocalAndroidAvds;
      }
      for (const name of avdNames) {
        if (localAvds?.invalid.has(name)) continue;
        if (!devices.some((device) => device.platform === "android" && device.name === name)) {
          devices.push({
            id: name,
            name,
            platform: "android",
            version: localAvds?.valid.get(name)?.version ?? "Android",
            booted: false,
            physical: false,
          });
        }
      }
      if (localAvds) {
        // Enrich missing versions from local metadata without dropping AVDs the hub already verified.
        for (let index = 0; index < devices.length; index += 1) {
          const device = devices[index]!;
          if (device.platform !== "android" || device.physical) continue;
          if (device.version === "Android") {
            const known = localAvds.valid.get(device.name);
            if (known && known.version !== "Android") {
              devices[index] = { ...device, version: known.version };
            }
          }
        }
      }
    }
    let simulatorsUnlisted =
      hubList.simulators.length === 0 &&
      (hubList.errors ?? []).some((error) => SIMULATOR_LIST_FAILED.test(error.message));
    if (!simulatorsUnlisted && (yield* options.platformAvailable("ios"))) {
      const simctl = yield* run("xcrun", ["simctl", "list", "devices", "available", "--json"], {
        maxOutputBytes: SIMCTL_LIST_MAX_OUTPUT_BYTES,
      });
      const parsed = simctl.code === 0 ? parseSimctlIosSimulators(simctl.stdout) : Option.none();
      const existingIosIds = new Set(
        devices.filter((device) => device.platform === "ios").map((device) => device.id),
      );
      if (Option.isSome(parsed)) {
        for (const simulator of parsed.value) {
          if (existingIosIds.has(simulator.id)) continue;
          existingIosIds.add(simulator.id);
          devices.push(simulator);
        }
      } else {
        details.push(
          simctl.code !== 0
            ? `Could not list iOS simulators (xcrun simctl list devices available --json, exit code ${simctl.code}). Discovered devices remain available.`
            : "Could not parse iOS simulators (xcrun simctl list devices available --json). Discovered devices remain available.",
        );
        if (hubList.simulators.length === 0) {
          simulatorsUnlisted = true;
        }
      }
    }
    return {
      devices,
      detail: details.join("\n") || undefined,
      androidDiscoveryIncomplete,
      ...(simulatorsUnlisted ? { incompletePlatforms: ["ios"] as const } : {}),
    };
  }).pipe(Effect.withSpan("DeviceHubOperations.list"));

  const boot: DeviceOperations["boot"] = Effect.fn("DeviceHubOperations.boot")(function* (device) {
    const result = yield* postJson(
      "/api/devices/boot",
      { platform: device.platform, id: device.id, name: device.name },
      "boot",
    ).pipe(Effect.flatMap((request) => hubJson(request, HubActionResult, "boot", BOOT_TIMEOUT)));
    if (!result.ok) {
      const canFallbackAndroidBoot =
        device.platform === "android" &&
        !device.physical &&
        Boolean(result.error?.startsWith(EMULATOR_PORT_ALLOC_FAILED)) &&
        Boolean(
          result.errors?.some(
            (error) =>
              error.message.startsWith(AVDMANAGER_LIST_FAILED) || isStaleAvdConfigError(error),
          ),
        );
      if (canFallbackAndroidBoot) {
        return yield* bootAndroidFallback(device);
      }
      // Keep the hub's launch command and nested failure available to agents for recovery.
      const diagnostics = [
        result.error,
        ...(result.errors ?? []).flatMap((error) => [error.message, error.error]),
      ]
        .filter((text) => text?.trim())
        .join("\n\n");
      return yield* new DeviceBootError({
        hostId,
        deviceId: device.id,
        reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
          diagnostics,
        )
          ? "disk_space"
          : /timed? out|timeout/i.test(diagnostics)
            ? "timeout"
            : "launch_failed",
        ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
        cause: result,
      });
    }
    if (device.platform === "ios") yield* attachIosStream(device.id, "boot");
    return result.serial ?? result.id ?? device.id;
  });

  const attach: DeviceOperations["attach"] = (device) =>
    device.platform === "ios"
      ? attachIosStream(device.id, "open").pipe(Effect.asVoid)
      : Effect.void;

  const shutdown: DeviceOperations["shutdown"] = Effect.fn("DeviceHubOperations.shutdown")(
    function* (device) {
      const postShutdown = (path: string, body: Record<string, string>) =>
        postJson(path, body, "shutdown").pipe(
          Effect.flatMap((request) => hubJson(request, HubActionResult, "shutdown")),
          Effect.flatMap((result) =>
            result.ok
              ? Effect.void
              : Effect.fail(
                  new DeviceOperationError({
                    operation: "shutdown",
                    reason: "hub_rejected",
                    cause: result,
                  }),
                ),
          ),
        );
      // serve-sim's shutdown closes its in-process capture session before it
      // runs `simctl shutdown`; the hub's generic shutdown can leave that
      // session cached across a reboot. serve-sim runs simctl bare, though, so
      // a simulator that is already off fails there.
      yield* device.platform === "ios"
        ? postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, { udid: device.id }).pipe(
            Effect.catch((cause) =>
              list.pipe(
                Effect.flatMap(({ devices }) =>
                  devices.find((candidate) => candidate.id === device.id)?.booted === false
                    ? Effect.logInfo("iOS simulator was already shut down", { deviceId: device.id })
                    : Effect.fail(cause),
                ),
              ),
            ),
          )
        : postShutdown("/api/devices/shutdown", { platform: device.platform, id: device.id });
    },
  );

  const defaultDisplayScreenshot = Effect.fn("DeviceHubOperations.defaultDisplayScreenshot")(
    function* (udid: string) {
      const capture = yield* run("sh", ["-c", DEFAULT_DISPLAY_SCREENSHOT, "sh", udid], {
        timeoutMs: Duration.toMillis(SCREENSHOT_TIMEOUT),
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (capture.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "command_failed",
          exitCode: capture.code,
          cause: capture.stderr.trim(),
        });
      }
      return new Uint8Array(Buffer.from(capture.stdout, "base64"));
    },
  );

  const screenshot: DeviceOperations["screenshot"] = (device) =>
    httpClient
      .execute(
        HttpClientRequest.post(
          `${origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`,
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
        Effect.timeout(SCREENSHOT_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "screenshot",
              reason:
                HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
                  ? "hub_rejected"
                  : "request_failed",
              cause,
            }),
        ),
        Effect.catchIf(
          (error) =>
            device.platform === "ios" &&
            runsOnXcode26Runtime(device.version) &&
            error.reason === "hub_rejected",
          () => defaultDisplayScreenshot(device.id),
        ),
        Effect.withSpan("DeviceHubOperations.screenshot"),
      );

  return { list, boot, attach, shutdown, screenshot };
};
