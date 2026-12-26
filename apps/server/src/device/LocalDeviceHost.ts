import { pruneLocalDeviceTools } from "./deviceToolMaintenance.ts";
import { deviceToolInstallMessage } from "@t3tools/contracts";
// The hub runs at origin root; T3 strips its prefix and the Device panel derives stream URLs from it.
import {
  type DefaultAndroidDeviceProfile,
  type DeviceHostSummary,
  DeviceOperationError,
  type DevicePlatform,
  type DevicePlatformAvailability,
  DevicePlatformUnavailableError,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
} from "@t3tools/contracts";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveNodeExecutable,
  type NodeRuntimeUnavailableError,
} from "@t3tools/shared/nodeRuntime";
import * as NetService from "@t3tools/shared/Net";
import { isCommandAvailable, resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import {
  makeAndroidFallbackBootCoordinator,
  makeDeviceHubOperations,
} from "./DeviceHubOperations.ts";
import {
  agentDeviceStateDir,
  type DeviceToolPaths,
  ensureAgentDevice,
  ensureDeviceHub,
  isAgentDeviceInstalled,
  isDeviceHubInstalled,
  deviceToolVersions,
  AGENT_DEVICE_VERSION,
  DEVICE_HUB_VERSION,
  installedAgentDeviceEntry,
} from "./DeviceToolchain.ts";

const HUB_READY_TIMEOUT_MS = 30_000;
const DAEMON_READY_TIMEOUT_MS = 30_000;
const DAEMON_POLL_MS = 100;
const HUB_RESTART_STABLE_UPTIME_MS = 60_000;
const HUB_RESTART_MAX_DELAY_MS = 30_000;
const CREATE_VIRTUAL_DEVICE_TIMEOUT_MS = 10 * 60_000;

const ANDROID_API_VERSION_MAP: Readonly<Record<number, string>> = {
  28: "9.0",
  29: "10.0",
  30: "11.0",
  31: "12.0",
  32: "12L",
  33: "13.0",
  34: "14.0",
  35: "15.0",
  36: "16.0",
};

const formatAndroidApiVersion = (apiLevel: number): string => {
  const release = ANDROID_API_VERSION_MAP[apiLevel];
  return release ? `Android ${release}` : `Android API ${apiLevel}`;
};

const parseAndroidVersionFromIni = (text: string): string | null => {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "target") {
      const match = /^android-(\d+)/i.exec(value);
      if (match) return formatAndroidApiVersion(Number(match[1]));
    }
    if (key === "image.sysdir.1") {
      const match = /android-(\d+)/i.exec(value);
      if (match) return formatAndroidApiVersion(Number(match[1]));
    }
  }
  return null;
};

const parseIniField = (text: string, field: string): string | null => {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    if (line.slice(0, eq).trim() === field) {
      const value = line.slice(eq + 1).trim();
      return value || null;
    }
  }
  return null;
};

const resolveAvdDirectory = (environment: NodeJS.ProcessEnv, path: Path.Path): string | null => {
  const explicitAvdHome = environment.ANDROID_AVD_HOME?.trim();
  if (explicitAvdHome) return explicitAvdHome;
  const androidUserHome = environment.ANDROID_USER_HOME?.trim();
  if (androidUserHome) return path.join(androidUserHome, "avd");
  const androidSdkHome = environment.ANDROID_SDK_HOME?.trim();
  if (androidSdkHome) return path.join(androidSdkHome, ".android", "avd");
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim();
  return home ? path.join(home, ".android", "avd") : null;
};

const inspectLocalAndroidAvds = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const avdDir = resolveAvdDirectory(environment, path);
  const valid = new Map<string, { readonly version: string }>();
  const invalid = new Set<string>();
  if (!avdDir) return { valid, invalid };
  const entries = yield* fs.readDirectory(avdDir).pipe(Effect.orElseSucceed(() => [] as string[]));
  const iniNames = new Set<string>();
  const avdDirNames = new Set<string>();
  for (const entry of entries) {
    if (entry.endsWith(".ini") && entry.length > 4) {
      iniNames.add(entry.slice(0, -4));
    } else if (entry.endsWith(".avd") && entry.length > 4) {
      avdDirNames.add(entry.slice(0, -4));
    }
  }
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  for (const name of iniNames) {
    const iniPath = path.join(avdDir, `${name}.ini`);
    const iniText = yield* fs.readFileString(iniPath).pipe(Effect.orElseSucceed(() => ""));
    const configuredPath = parseIniField(iniText, "path");
    const avdPath =
      configuredPath && path.isAbsolute(configuredPath)
        ? configuredPath
        : path.join(avdDir, `${name}.avd`);
    const configPath = path.join(avdPath, "config.ini");
    if (!(yield* exists(configPath))) {
      invalid.add(name);
      continue;
    }
    let version = parseAndroidVersionFromIni(iniText);
    if (!version) {
      const configText = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ""));
      version = parseAndroidVersionFromIni(configText);
    }
    valid.set(name, { version: version ?? "Android" });
  }
  for (const name of avdDirNames) {
    if (!iniNames.has(name)) {
      invalid.add(name);
    }
  }
  return { valid, invalid };
});

const isExecutableFile = Effect.fn("LocalDeviceHost.isExecutableFile")(function* (
  file: string,
  environment: NodeJS.ProcessEnv,
) {
  return (yield* resolveCommandPath(file, { env: environment })) !== null;
});

const resolveJavaHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const javaBinary = windows ? "java.exe" : "java";
  const readDir = (dir: string) =>
    fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as string[]));
  const isMacOsJavaStub = (file: string) =>
    platform === "darwin" && path.normalize(file) === "/usr/bin/java";
  const hasJava = (candidate: string) => {
    if (!candidate) return Effect.succeed(false);
    const bin = path.join(candidate, "bin", javaBinary);
    if (isMacOsJavaStub(bin)) return Effect.succeed(false);
    return isExecutableFile(bin, environment);
  };

  const explicitJavaHome = environment.JAVA_HOME?.trim();
  if (explicitJavaHome && (yield* hasJava(explicitJavaHome))) {
    return explicitJavaHome;
  }

  const candidates: Array<string> = [];
  // 1. Android Studio bundled JBR.
  if (platform === "darwin") {
    for (const appsDir of ["/Applications", ...(home ? [path.join(home, "Applications")] : [])]) {
      const entries = (yield* readDir(appsDir))
        .filter((name) => name.startsWith("Android Studio") && name.endsWith(".app"))
        .toSorted((a, b) =>
          a === "Android Studio.app" ? -1 : b === "Android Studio.app" ? 1 : a.localeCompare(b),
        );
      for (const app of entries) {
        candidates.push(path.join(appsDir, app, "Contents", "jbr", "Contents", "Home"));
        candidates.push(path.join(appsDir, app, "Contents", "jbr"));
      }
    }
  } else if (platform === "linux") {
    if (home) {
      candidates.push(path.join(home, ".local", "opt", "android-studio", "jbr"));
      candidates.push(path.join(home, "android-studio", "jbr"));
    }
    candidates.push("/opt/android-studio/jbr", "/usr/local/android-studio/jbr");
  } else if (windows) {
    const programFiles = environment.ProgramFiles ?? "C:\\Program Files";
    const localAppData =
      environment.LOCALAPPDATA ?? (home ? path.join(home, "AppData", "Local") : "");
    candidates.push(path.join(programFiles, "Android", "Android Studio", "jbr"));
    if (localAppData) {
      candidates.push(path.join(localAppData, "Programs", "Android Studio", "jbr"));
    }
  }

  // 2. Google Android CLI bundled JRE (when it ships a bin/java executable).
  if (home) {
    const bundlesDir = path.join(home, ".android", "cli", "bundles");
    const bundles = (yield* readDir(bundlesDir)).toSorted();
    for (const bundle of bundles) {
      candidates.push(path.join(bundlesDir, bundle, "jre"));
      candidates.push(path.join(bundlesDir, bundle, "jre", "Contents", "Home"));
    }
  }

  // 3. Homebrew OpenJDK (keg-only on macOS/Linuxbrew; absent from default PATH/java_home).
  if (!windows) {
    for (const optDir of ["/opt/homebrew/opt", "/usr/local/opt"]) {
      const entries = (yield* readDir(optDir))
        .filter((name) => name === "openjdk" || name.startsWith("openjdk@"))
        .toSorted((a, b) => {
          if (a === "openjdk") return -1;
          if (b === "openjdk") return 1;
          const numA = Number(a.slice("openjdk@".length));
          const numB = Number(b.slice("openjdk@".length));
          if (Number.isFinite(numA) && Number.isFinite(numB)) return numB - numA;
          return a.localeCompare(b);
        });
      for (const entry of entries) {
        candidates.push(path.join(optDir, entry, "libexec", "openjdk.jdk", "Contents", "Home"));
        candidates.push(path.join(optDir, entry));
      }
    }
  }

  // 4. Common system JDK locations.
  if (platform === "darwin") {
    for (const jvmDir of [
      "/Library/Java/JavaVirtualMachines",
      ...(home ? [path.join(home, "Library", "Java", "JavaVirtualMachines")] : []),
    ]) {
      const entries = (yield* readDir(jvmDir)).toSorted().toReversed();
      for (const entry of entries) {
        candidates.push(path.join(jvmDir, entry, "Contents", "Home"));
      }
    }
  } else if (platform === "linux") {
    candidates.push("/usr/lib/jvm/default-java");
    const entries = (yield* readDir("/usr/lib/jvm")).toSorted().toReversed();
    for (const entry of entries) {
      if (entry !== "default-java") candidates.push(path.join("/usr/lib/jvm", entry));
    }
  } else if (windows) {
    const programFiles = environment.ProgramFiles ?? "C:\\Program Files";
    for (const vendorDir of ["Java", "Eclipse Adoptium", "Microsoft"]) {
      const base = path.join(programFiles, vendorDir);
      const entries = (yield* readDir(base)).toSorted().toReversed();
      for (const entry of entries) {
        candidates.push(path.join(base, entry));
      }
    }
  }

  for (const candidate of candidates) {
    if (yield* hasJava(candidate)) return candidate;
  }

  // 5. Fallback to PATH for a non-stub Java binary (after local locations to avoid slow network shares).
  // On macOS, /usr/bin/java is an always-present stub that fails when no system JDK is installed.
  const searchPath = environment.PATH ?? environment.Path ?? "";
  for (const directory of searchPath.split(windows ? ";" : ":")) {
    if (!directory) continue;
    const candidateBin = path.join(directory, javaBinary);
    if (isMacOsJavaStub(candidateBin)) continue;
    if (!(yield* isExecutableFile(candidateBin, environment))) continue;
    const resolved = yield* fs
      .realPath(candidateBin)
      .pipe(Effect.orElseSucceed(() => candidateBin));
    if (isMacOsJavaStub(resolved)) continue;
    const parentDir = path.dirname(resolved);
    if (path.basename(parentDir).toLowerCase() === "bin") {
      const derivedHome = path.dirname(parentDir);
      if (yield* hasJava(derivedHome)) return derivedHome;
    }
  }
  return null;
});

// Persist hub state so restarts without finalizers can clean up orphaned loopback listeners.
const HubStateFile = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  entryPath: Schema.String,
});
const decodeHubStateFile = Schema.decodeUnknownEffect(Schema.fromJsonString(HubStateFile));
const encodeHubStateFile = Schema.encodeUnknownEffect(Schema.fromJsonString(HubStateFile));

const AgentDeviceDaemonFile = Schema.Struct({
  httpPort: Schema.Int,
  token: Schema.String,
  pid: Schema.optional(Schema.Int),
  version: Schema.optional(Schema.String),
});
const decodeDaemonFile = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentDeviceDaemonFile));

const decodeAgentDeviceFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        details: Schema.Struct({
          reason: Schema.String,
          inspection: Schema.optional(Schema.Struct({ reason: Schema.String })),
        }),
      }),
    }),
  ),
);

interface HubProcess {
  readonly nodePath: string;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  readonly origin: string;
  readonly startedAtMillis: number;
}

interface RunningHost {
  readonly hub: HubProcess;
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
  readonly helpers: DeviceHost.DeviceHostReady["helpers"];
}

const androidSdkReason = (sdk: {
  readonly root: string | null;
  readonly adb: boolean;
  readonly emulator: boolean;
  readonly avdmanager: boolean;
  readonly legacyAvdmanager: boolean;
  readonly androidCli: string | null;
}): string | null => {
  if (!sdk.root)
    return "Android SDK was not found. Install it with the Android CLI or Android Studio, or set ANDROID_HOME to your SDK directory.";
  if (!sdk.adb)
    return `Android SDK Platform-Tools are missing from ${sdk.root}. Install them with the Android CLI or Android Studio's SDK Manager.`;
  if (!sdk.emulator)
    return `Android Emulator is missing from ${sdk.root}. Install it with the Android CLI or Android Studio's SDK Manager.`;
  if (!sdk.avdmanager && !sdk.androidCli) {
    if (sdk.legacyAvdmanager)
      return `The Android SDK command-line tools in ${sdk.root} appear to be an older, unsupported version. Install Android SDK Command-line Tools (latest) in Android Studio's SDK Manager under SDK Tools.`;
    return `Android SDK Command-line Tools (latest) or Android CLI are missing from ${sdk.root}. Install the Android CLI or Command-line Tools (latest) in Android Studio's SDK Manager.`;
  }
  return null;
};

const platformReason = Effect.fn("LocalDeviceHost.platformReason")(function* (
  platform: DevicePlatform,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const hostPlatform = yield* HostProcess.Platform;
  if (platform === "ios") {
    if (hostPlatform !== "darwin") return "iOS Simulators need macOS with Xcode.";
    if (!(yield* isCommandAvailable("xcrun"))) return "Xcode command line tools were not found.";
    return null;
  }
  return androidSdkReason(yield* androidSdk);
});

const resolveAndroidCli = Effect.fn("LocalDeviceHost.resolveAndroidCli")(function* (options?: {
  readonly includePath?: boolean;
}) {
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const cliNames = windows ? ["android-cli.exe", "android.exe"] : ["android-cli", "android"];
  if (home) {
    for (const name of cliNames) {
      const candidate = path.join(home, ".android", "bin", name);
      if (yield* isExecutableFile(candidate, environment)) return candidate;
    }
  }
  if (options?.includePath === false) return null;
  const searchPath = environment.PATH ?? environment.Path ?? "";
  for (const directory of searchPath.split(windows ? ";" : ":")) {
    if (!directory) continue;
    for (const name of cliNames) {
      const candidate = path.join(directory, name);
      if (!(yield* isExecutableFile(candidate, environment))) continue;
      // Ignore the obsolete SDK `tools/android` launcher script.
      if (
        (name === "android" || name === "android.exe") &&
        path.basename(directory).toLowerCase() === "tools"
      ) {
        continue;
      }
      return candidate;
    }
  }
  return null;
});

const androidSdk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  // Check the standard ~/.android/bin install first without probing PATH (which may hold network shares).
  const homeAndroidCli = yield* resolveAndroidCli({ includePath: false });
  const explicit = [environment.ANDROID_HOME?.trim(), environment.ANDROID_SDK_ROOT?.trim()].filter(
    (root): root is string => !!root,
  );
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const adbBinary = windows ? "adb.exe" : "adb";
  const avdmanagerBinary = windows ? "avdmanager.bat" : "avdmanager";
  const inspect = Effect.fnUntraced(function* (root: string, allowPathCliLookup: boolean) {
    const adb = yield* exists(path.join(root, "platform-tools", adbBinary));
    const emulator = yield* exists(
      path.join(root, "emulator", windows ? "emulator.exe" : "emulator"),
    );
    const avdmanager = yield* exists(
      path.join(root, "cmdline-tools", "latest", "bin", avdmanagerBinary),
    );
    const legacyAvdmanager =
      !avdmanager && (yield* exists(path.join(root, "tools", "bin", avdmanagerBinary)));
    const androidCli =
      homeAndroidCli ??
      (allowPathCliLookup && adb && emulator && !avdmanager
        ? yield* resolveAndroidCli({ includePath: true })
        : null);
    return { root, adb, emulator, avdmanager, legacyAvdmanager, androidCli };
  });
  const candidates = [
    ...explicit,
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    path.join(environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Android", "Sdk"),
  ];
  for (const root of candidates) {
    const sdk = yield* inspect(root, true);
    if (sdk.adb || sdk.emulator) return sdk;
  }
  // PATH entries can be slow to stat (network shares), so only consult them after the standard locations miss.
  const searchPath = environment.PATH ?? environment.Path ?? "";
  for (const directory of searchPath.split(windows ? ";" : ":")) {
    if (!directory) continue;
    const adb = path.join(directory, adbBinary);
    if (!(yield* exists(adb))) continue;
    const resolved = yield* fs.realPath(adb).pipe(Effect.orElseSucceed(() => adb));
    const sdk = yield* inspect(path.dirname(path.dirname(resolved)), true);
    if (sdk.adb || sdk.emulator) return sdk;
  }
  // No real SDK anywhere: report what the configured root is missing.
  if (explicit[0]) return yield* inspect(explicit[0], false);
  return {
    root: null,
    adb: false,
    emulator: false,
    avdmanager: false,
    legacyAvdmanager: false,
    androidCli: homeAndroidCli,
  };
});

const deviceHostEnvironment = (
  environment: NodeJS.ProcessEnv,
  sdkRoot: string | null,
  hostPlatform: NodeJS.Platform,
  path: Path.Path,
  javaHome: string | null = null,
): NodeJS.ProcessEnv => {
  if (!sdkRoot && !javaHome) return environment;
  const separator = hostPlatform === "win32" ? ";" : ":";
  const pathEntries: Array<string> = [];
  if (sdkRoot) {
    pathEntries.push(path.join(sdkRoot, "platform-tools"), path.join(sdkRoot, "emulator"));
  }
  if (javaHome) {
    pathEntries.push(path.join(javaHome, "bin"));
  }
  const existingPath = environment.PATH ?? environment.Path ?? "";
  if (existingPath) pathEntries.push(existingPath);
  return {
    ...environment,
    ...(sdkRoot ? { ANDROID_HOME: sdkRoot } : {}),
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    PATH: pathEntries.join(separator),
  };
};

const hubEnvironment = Effect.fn("LocalDeviceHost.hubEnvironment")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const env: NodeJS.ProcessEnv = { ...environment, FORCE_COLOR: "0", NO_COLOR: "1" };
  const platform = yield* HostProcess.Platform;
  const uid = yield* HostProcess.UserId;
  if (env.ANDROID_HOME) {
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const emulator = path.join(
      env.ANDROID_HOME,
      "emulator",
      platform === "win32" ? "emulator.exe" : "emulator",
    );
    const cameraArgs = yield* Effect.forEach(["front", "back"], (facing) =>
      runner
        .run({
          command: emulator,
          args: [`-help-camera-${facing}`],
          env,
          timeout: Duration.seconds(5),
        })
        .pipe(
          Effect.map((result) => {
            const help = `${result.stdout}\n${result.stderr}`;
            // The hub wires imagefile cameras unconditionally; older SDK emulators reject that mode.
            return result.code === 0 && /\bemulated\b/.test(help) && !/\bimagefile\b/.test(help)
              ? `-camera-${facing} emulated`
              : "";
          }),
          Effect.orElseSucceed(() => ""),
        ),
    );
    const overrides = cameraArgs.filter(Boolean).join(" ");
    if (overrides) {
      env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = [overrides, env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS]
        .filter(Boolean)
        .join(" ");
    }
  }
  if (platform === "linux" && env.XDG_RUNTIME_DIR === undefined && uid !== undefined) {
    // SSH sessions may omit the directory where the emulator publishes its gRPC token.
    const runtimeDir = `/run/user/${uid}`;
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.stat(runtimeDir).pipe(Effect.option);
    if (
      stat._tag === "Some" &&
      stat.value.type === "Directory" &&
      Option.contains(stat.value.uid, uid)
    ) {
      env.XDG_RUNTIME_DIR = runtimeDir;
    }
  }
  return env;
});

/** Only a Mac can list Apple simulators; elsewhere the hub's attempt surfaces as an error. */
const hubPlatformArguments = (hostPlatform: NodeJS.Platform) =>
  hostPlatform === "darwin" ? [] : ["--platform", "android"];

export const make = Effect.fn("LocalDeviceHost.make")(function* (
  initialSupervision?: DeviceHost.DeviceHostSupervision,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const net = yield* NetService.NetService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  // Resolved per use: the desktop shell snapshot can select another SDK after the host exists.
  const currentSdk = androidSdk.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, hostPlatform),
  );
  const currentJavaHome = resolveJavaHome.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, hostPlatform),
  );
  const currentLocalAvds = inspectLocalAndroidAvds.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Environment, environment),
  );
  const fallbackBootCoordinator = makeAndroidFallbackBootCoordinator();
  const currentHostEnvironment = Effect.all([currentSdk, currentJavaHome]).pipe(
    Effect.map(([sdk, javaHome]) =>
      deviceHostEnvironment(environment, sdk.root, hostPlatform, path, javaHome),
    ),
  );
  const startLock = yield* Semaphore.make(1);
  const runningRef = yield* Ref.make<RunningHost | null>(null);
  const restartDelayRef = yield* Ref.make(0);
  const supervisionRef = yield* Ref.make<DeviceHost.DeviceHostSupervision>(
    initialSupervision ?? {
      shouldRestartHub: Effect.succeed(false),
      onHubIdle: Effect.void,
    },
  );
  const hostId = LOCAL_DEVICE_HOST_ID;

  const platformAvailability = Effect.fn("LocalDeviceHost.platformAvailability")(function* (
    platform: DevicePlatform,
  ): Effect.fn.Return<DevicePlatformAvailability> {
    if (platform === "ios") {
      const reason = yield* platformReason("ios").pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provideService(HostProcess.Platform, hostPlatform),
      );
      return reason === null
        ? { platform, available: true }
        : { platform, available: false, reason };
    }
    const [sdk, avds] = yield* Effect.all([currentSdk, currentLocalAvds]);
    const reason = androidSdkReason(sdk);
    if (reason !== null) return { platform, available: false, reason };
    const hasVirtualDevices = avds.valid.size > 0;
    // When avdmanager is installed, androidSdk skips PATH lookup; check PATH on demand when 0 AVDs exist.
    const androidCli =
      sdk.androidCli ??
      (hasVirtualDevices
        ? null
        : yield* resolveAndroidCli({ includePath: true }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(HostProcess.Environment, environment),
            Effect.provideService(HostProcess.Platform, hostPlatform),
          ));
    return {
      platform,
      available: true,
      hasVirtualDevices,
      ...(androidCli ? { canCreateDefaultDevice: true } : {}),
    };
  });

  const summary: Effect.Effect<DeviceHostSummary> = Effect.gen(function* () {
    const [platforms, hubInstalled, agentDeviceInstalled] = yield* Effect.all([
      Effect.all([platformAvailability("ios"), platformAvailability("android")]),
      isDeviceHubInstalled(config.baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
      isAgentDeviceInstalled(config.baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    ]);
    const running = yield* Ref.get(runningRef);
    const daemon = running?.agentDevice
      ? yield* readDaemonFile().pipe(Effect.option)
      : Option.none();
    const hubAlive = running
      ? yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false))
      : false;
    const agentAlive =
      Option.isSome(daemon) && daemon.value.pid ? yield* isProcessAlive(daemon.value.pid) : false;
    const tools = yield* deviceToolVersions(config.baseDir, {
      ...(hubAlive ? { hub: DEVICE_HUB_VERSION } : {}),
      ...(agentAlive && Option.isSome(daemon) && daemon.value.version
        ? { agent: daemon.value.version }
        : {}),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return {
      tools,
      id: hostId,
      kind: "local",
      label: LOCAL_DEVICE_HOST_LABEL,
      platforms,
      hubInstalled,
      agentDeviceInstalled,
    };
  });

  const stopHub = (hub: HubProcess | undefined) =>
    hub ? Scope.close(hub.scope, Exit.void).pipe(Effect.ignore) : Effect.void;

  const hubStatePath = () => path.join(agentDeviceStateDir(path, config.stateDir), "hub.json");

  const isProcessAlive = (pid: number) =>
    Effect.sync(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });

  // Check PID and entry path before reaping; the PID may have been recycled.
  const reapStaleHub = Effect.gen(function* () {
    const previous = yield* fs
      .readFileString(hubStatePath())
      .pipe(Effect.flatMap(decodeHubStateFile), Effect.option);
    if (previous._tag === "None") return;
    const alive = yield* isProcessAlive(previous.value.pid);
    if (alive) {
      const commandLine = yield* runner
        .run({
          command: "ps",
          args: ["-o", "command=", "-p", String(previous.value.pid)],
          timeout: Duration.seconds(5),
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => result.stdout),
          Effect.orElseSucceed(() => ""),
        );
      if (commandLine.includes(previous.value.entryPath)) {
        yield* Effect.logWarning("Stopping a device hub left behind by a previous server", {
          pid: previous.value.pid,
          port: previous.value.port,
        });
        yield* Effect.sync(() => {
          try {
            process.kill(previous.value.pid, "SIGTERM");
          } catch {}
        });
      }
    }
    yield* fs.remove(hubStatePath(), { force: true }).pipe(Effect.ignore);
  }).pipe(Effect.ignoreCause);

  const recordHub = (hub: HubProcess, hubTool: DeviceToolPaths) =>
    encodeHubStateFile({
      pid: Number(hub.child.pid),
      port: Number(new URL(hub.origin).port),
      entryPath: hubTool.entryPath,
    }).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: hubStatePath(), contents }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignore,
    );

  const spawnHub = Effect.fn("LocalDeviceHost.spawnHub")(function* (
    hubTool: DeviceToolPaths,
    nodePath: string,
  ): Effect.fn.Return<HubProcess, DeviceHost.DeviceHostError> {
    yield* reapStaleHub;
    yield* fs
      .makeDirectory(agentDeviceStateDir(path, config.stateDir), { recursive: true })
      .pipe(Effect.ignore);
    const port = yield* net.reserveLoopbackPort("127.0.0.1").pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "reserving a port for the device hub",
            cause,
          }),
      ),
    );
    const origin = `http://127.0.0.1:${port}`;
    const scope = yield* Scope.make("sequential");
    // The hub is not recorded yet; stop it on failure or interruption from spawn onward.
    return yield* Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            nodePath,
            [
              hubTool.entryPath,
              "--port",
              String(port),
              "--host",
              "127.0.0.1",
              "--hide-sidebar",
              "--hide-boot-device",
              ...hubPlatformArguments(hostPlatform),
            ],
            {
              cwd: workingDirectory,
              detached: false,
              shell: false,
              stdout: "pipe",
              stderr: "pipe",
              env: yield* hubEnvironment(yield* currentHostEnvironment).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ProcessRunner.ProcessRunner, runner),
                Effect.provideService(HostProcess.Platform, hostPlatform),
              ),
            },
          ),
        )
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new DeviceHost.DeviceHostError({
                hostId,
                step: "starting the device hub",
                cause,
              }),
          ),
        );
      const startedAtMillis = yield* Clock.currentTimeMillis;
      const hub: HubProcess = { child, scope, origin, startedAtMillis, nodePath };
      yield* Effect.forkIn(observeHubOutput(hub), scope);
      yield* waitForHttpReady({
        baseUrl: origin,
        path: "/readyz",
        timeoutMs: HUB_READY_TIMEOUT_MS,
        makeError: (info) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "waiting for the device hub to answer",
            cause: info.cause,
          }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      yield* recordHub(hub, hubTool);
      yield* Effect.logInfo("Device hub started", { pid: Number(child.pid), port });
      return hub;
    }).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  const observeHubOutput = (hub: HubProcess) =>
    hub.child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => line.trim()),
      Stream.filter((line) => line.length > 0),
      Stream.runForEach((line) =>
        Effect.logDebug("Device hub output", { pid: Number(hub.child.pid), output: line }),
      ),
      Effect.ignoreCause,
    );

  const retireIdleHub = Effect.fn("LocalDeviceHost.retireIdleHub")(function* (hub: HubProcess) {
    yield* Ref.set(runningRef, null);
    yield* Ref.set(restartDelayRef, 0);
    yield* stopHub(hub);
    yield* fs.remove(hubStatePath(), { force: true }).pipe(Effect.ignore);
    yield* Effect.logInfo("Device hub exited while idle; staying stopped until next use", {
      pid: Number(hub.child.pid),
    });
  });

  // Waits for the hub's lifetime and re-forks on restart; a span would nest across restarts.
  const superviseHub: (hub: HubProcess, hubTool: DeviceToolPaths) => Effect.Effect<void> =
    Effect.fnUntraced(
      function* (hub: HubProcess, hubTool: DeviceToolPaths) {
        yield* Effect.result(hub.child.exitCode);
        const decision = yield* startLock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(runningRef);
            if (current?.hub !== hub) return { kind: "ignore" as const };
            const supervision = yield* Ref.get(supervisionRef);
            if (!(yield* supervision.shouldRestartHub)) {
              yield* retireIdleHub(hub);
              return { kind: "retired" as const, onHubIdle: supervision.onHubIdle };
            }
            const uptime = (yield* Clock.currentTimeMillis) - hub.startedAtMillis;
            const delay = yield* Ref.modify(restartDelayRef, (currentDelay) => {
              if (uptime >= HUB_RESTART_STABLE_UPTIME_MS) return [0, 0];
              const next =
                currentDelay === 0 ? 1_000 : Math.min(currentDelay * 2, HUB_RESTART_MAX_DELAY_MS);
              return [currentDelay, next];
            });
            return { kind: "restart" as const, delay };
          }),
        );
        if (decision.kind === "ignore") return;
        if (decision.kind === "retired") {
          yield* decision.onHubIdle;
          return;
        }
        yield* Effect.logWarning("Device hub exited; restarting", {
          pid: Number(hub.child.pid),
          delayMs: decision.delay,
        });
        yield* Effect.sleep(Duration.millis(decision.delay));
        const afterSleep = yield* startLock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(runningRef);
            if (current?.hub !== hub) return { kind: "ignore" as const };
            const supervision = yield* Ref.get(supervisionRef);
            if (!(yield* supervision.shouldRestartHub)) {
              yield* retireIdleHub(hub);
              return { kind: "retired" as const, onHubIdle: supervision.onHubIdle };
            }
            yield* stopHub(hub);
            const replacement = yield* spawnHub(hubTool, hub.nodePath);
            yield* Ref.set(runningRef, { ...current, hub: replacement });
            yield* Effect.forkDetach(superviseHub(replacement, hubTool));
            return { kind: "restarted" as const };
          }),
        );
        if (afterSleep.kind === "retired") {
          yield* afterSleep.onHubIdle;
        }
      },
      Effect.catchCause((cause) => Effect.logWarning("Device hub supervisor failed", { cause })),
    );

  const daemonFilePath = () => path.join(agentDeviceStateDir(path, config.stateDir), "daemon.json");

  const readDaemonFile = Effect.fn("LocalDeviceHost.readDaemonFile")(function* () {
    const raw = yield* fs.readFileString(daemonFilePath());
    return yield* decodeDaemonFile(raw);
  });

  const startAgentDeviceDaemon = Effect.fn("LocalDeviceHost.startAgentDeviceDaemon")(function* (
    agentTool: Pick<DeviceToolPaths, "entryPath">,
    nodePath: string,
  ): Effect.fn.Return<
    DeviceHost.AgentDeviceEndpoint,
    | DeviceHost.DeviceHostError
    | DeviceHost.DeviceHostTimeoutError
    | DeviceHost.AgentDeviceStartError
  > {
    const stateDir = agentDeviceStateDir(path, config.stateDir);
    yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(Effect.ignore);
    const existing = yield* readDaemonFile().pipe(Effect.option);
    const daemonEnvironment: NodeJS.ProcessEnv = {
      ...(yield* currentHostEnvironment),
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: "http",
      // Disable the five-minute idle timeout; the server owns shutdown.
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "0",
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    const toEndpoint = (
      file: typeof AgentDeviceDaemonFile.Type,
    ): DeviceHost.AgentDeviceEndpoint => ({
      baseUrl: `http://127.0.0.1:${file.httpPort}`,
      token: file.token,
      entryPath: agentTool.entryPath,
    });
    if (existing._tag === "Some") {
      const alive = yield* HttpClient.withScope(httpClient)
        .get(`http://127.0.0.1:${existing.value.httpPort}/health`)
        .pipe(
          Effect.timeout(Duration.seconds(2)),
          Effect.flatMap((response) =>
            response.arrayBuffer.pipe(Effect.as(response.status === 200)),
          ),
          Effect.scoped,
          Effect.orElseSucceed(() => false),
        );
      if (alive) return toEndpoint(existing.value);
      yield* fs.remove(daemonFilePath(), { force: true }).pipe(Effect.ignore);
    }
    // No `daemon start` exists; `devices` is the cheapest command that starts and awaits it.
    const runResult = yield* runner
      .run({
        command: nodePath,
        args: [agentTool.entryPath, "devices", "--json"],
        env: daemonEnvironment,
        timeout: Duration.millis(DAEMON_READY_TIMEOUT_MS),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.result);
    // Discovery may fail after startup; accept a published endpoint or preserve the CLI failure.
    const started = yield* readDaemonFile().pipe(Effect.option);
    if (started._tag === "Some") return toEndpoint(started.value);
    if (runResult._tag === "Failure") {
      return yield* new DeviceHost.DeviceHostError({
        hostId,
        step: "starting agent tools",
        cause: runResult.failure,
      });
    }
    const result = runResult.success;
    if (result.timedOut) {
      return yield* new DeviceHost.DeviceHostTimeoutError({
        hostId,
        timeoutMs: DAEMON_READY_TIMEOUT_MS,
      });
    }
    if (result.code !== 0) {
      const failure = decodeAgentDeviceFailure(result.stdout);
      const details = Option.isSome(failure) ? failure.value.error.details : undefined;
      const reason =
        details?.reason === "daemon_registration_unproven"
          ? details.inspection?.reason === "non-directory"
            ? "daemon_lock_not_directory"
            : "daemon_registration_unproven"
          : details?.reason === "daemon_retirement_unconfirmed"
            ? "daemon_retirement_unconfirmed"
            : "command_failed";
      return yield* new DeviceHost.AgentDeviceStartError({
        hostId,
        stateDir,
        exitCode: result.code === null ? null : Number(result.code),
        reason,
        cause: result,
      });
    }
    const deadline = (yield* Clock.currentTimeMillis) + DAEMON_READY_TIMEOUT_MS;
    while (true) {
      const file = yield* readDaemonFile().pipe(Effect.option);
      if (file._tag === "Some") return toEndpoint(file.value);
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* new DeviceHost.DeviceHostTimeoutError({
          hostId,
          timeoutMs: DAEMON_READY_TIMEOUT_MS,
        });
      }
      yield* Effect.sleep(Duration.millis(DAEMON_POLL_MS));
    }
  });

  // The daemon may predate this process (an earlier server was killed, possibly on an
  // older pin), so stop it with the CLI of its recorded version when that is installed.
  const stopAgentDeviceDaemon = Effect.gen(function* () {
    if (!(yield* fs.exists(daemonFilePath()))) return;
    const recorded = yield* readDaemonFile().pipe(Effect.option);
    if (
      Option.isSome(recorded) &&
      recorded.value.pid &&
      !(yield* isProcessAlive(recorded.value.pid))
    ) {
      return yield* fs.remove(daemonFilePath(), { force: true });
    }
    const entryPath = yield* installedAgentDeviceEntry(config.baseDir, [
      ...(Option.isSome(recorded) && recorded.value.version ? [recorded.value.version] : []),
      AGENT_DEVICE_VERSION,
    ]);
    if (!entryPath) return;
    const hostEnvironment = yield* currentHostEnvironment;
    const nodePath = yield* resolveNodeExecutable("Local device support", hostEnvironment).pipe(
      Effect.provideService(HostProcess.Platform, hostPlatform),
    );
    yield* runner.run({
      command: nodePath,
      args: [
        entryPath,
        "daemon",
        "stop",
        "--state-dir",
        agentDeviceStateDir(path, config.stateDir),
      ],
      env: { ...hostEnvironment, AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1" },
      timeout: Duration.seconds(10),
      timeoutBehavior: "timedOutResult",
    });
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.ignore,
  );

  const ensureHubReady = Effect.fn("LocalDeviceHost.ensureHubReady")(function* (
    onPhase: (phase: "installing" | "starting", detail?: string) => Effect.Effect<void>,
  ): Effect.fn.Return<RunningHost, DeviceHost.DeviceHostError | NodeRuntimeUnavailableError> {
    const running = yield* Ref.get(runningRef);
    // A dead hub's record stays until a replacement is published: the agent
    // daemon outlives the hub, and close needs its endpoint if the restart fails.
    if (running) {
      const alive = yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false));
      if (alive) return running;
    }
    const nodePath = yield* resolveNodeExecutable(
      "Local device support",
      yield* currentHostEnvironment,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, hostPlatform),
    );
    const installed = yield* isDeviceHubInstalled(config.baseDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!installed) {
      const inventory = yield* summary;
      yield* onPhase("installing", deviceToolInstallMessage("device hub", inventory.tools?.hub));
    }
    const hubTool = yield* ensureDeviceHub(config.baseDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "installing device support",
            cause,
          }),
      ),
    );
    yield* onPhase("starting");
    const hub = yield* spawnHub(hubTool, nodePath);
    const next = yield* Effect.gen(function* () {
      yield* pruneLocalDeviceTools(config.baseDir, nodePath, "hub").pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.ignore,
      );
      const candidate = helperPaths(hubTool);
      const [axExists, cliExists] = yield* Effect.all([
        fs.exists(candidate.serveSimAxSettings).pipe(Effect.orElseSucceed(() => false)),
        fs.exists(candidate.serveSimCli).pipe(Effect.orElseSucceed(() => false)),
      ]);
      const next: RunningHost = {
        hub,
        agentDevice: running?.agentDevice ?? null,
        helpers: {
          serveSimAxSettings: axExists ? candidate.serveSimAxSettings : null,
          serveSimCli: cliExists ? candidate.serveSimCli : null,
        },
      };
      yield* Ref.set(runningRef, next);
      return next;
    }).pipe(Effect.onError(() => stopHub(hub)));
    yield* Ref.set(restartDelayRef, 0);
    yield* Effect.forkDetach(superviseHub(hub, hubTool));
    return next;
  });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    startLock.withPermits(1)(ensureHubReady(onPhase).pipe(Effect.map(toReady)));

  const ensureAgentReady: DeviceHost.DeviceHost["Service"]["ensureAgentReady"] = (onPhase) =>
    startLock.withPermits(1)(
      Effect.gen(function* (): Generator<
        Effect.Effect<
          unknown,
          | DeviceHost.DeviceHostError
          | DeviceHost.DeviceHostTimeoutError
          | DeviceHost.AgentDeviceStartError
          | NodeRuntimeUnavailableError
        >,
        DeviceHost.DeviceHostAgentReady
      > {
        const running = yield* ensureHubReady(onPhase);
        if (running.agentDevice) {
          const agentDevice = yield* startAgentDeviceDaemon(
            running.agentDevice,
            running.hub.nodePath,
          );
          yield* Ref.set(runningRef, { ...running, agentDevice });
          return { ...toReady(running), agentDevice };
        }
        const installed = yield* isAgentDeviceInstalled(config.baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (!installed) {
          const inventory = yield* summary;
          yield* onPhase(
            "installing",
            deviceToolInstallMessage("agent tools", inventory.tools?.agent),
          );
        }
        const agentTool = yield* ensureAgentDevice(config.baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.mapError(
            (cause) =>
              new DeviceHost.DeviceHostError({
                hostId,
                step: "installing agent tools",
                cause,
              }),
          ),
        );
        yield* onPhase("starting");
        const agentDevice = yield* startAgentDeviceDaemon(agentTool, running.hub.nodePath);
        yield* pruneLocalDeviceTools(config.baseDir, running.hub.nodePath, "agent").pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.ignore,
        );
        const next = { ...running, agentDevice };
        yield* Ref.set(runningRef, next);
        return { ...toReady(next), agentDevice };
      }),
    );

  const helperPaths = (hubTool: DeviceToolPaths) => {
    const serveSimDist = path.join(
      hubTool.installDir,
      "node_modules",
      "expo-device-hub",
      "vendor",
      "serve-sim",
      "dist",
    );
    return {
      serveSimAxSettings: path.join(serveSimDist, "simax", "serve-sim-ax-settings"),
      serveSimCli: path.join(serveSimDist, "serve-sim.js"),
    };
  };

  const run: DeviceHost.DeviceHostReady["run"] = (command, args, options) =>
    Effect.all([currentSdk, currentJavaHome]).pipe(
      Effect.flatMap(([sdk, javaHome]) =>
        runner.run({
          command:
            command === "emulator" && sdk.root
              ? path.join(
                  sdk.root,
                  "emulator",
                  hostPlatform === "win32" ? "emulator.exe" : "emulator",
                )
              : command,
          args,
          cwd: workingDirectory,
          env: deviceHostEnvironment(environment, sdk.root, hostPlatform, path, javaHome),
          timeout: Duration.millis(options?.timeoutMs ?? 20_000),
          timeoutBehavior: "timedOutResult",
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options?.maxOutputBytes === undefined
            ? {}
            : { maxOutputBytes: options.maxOutputBytes }),
        }),
      ),
      Effect.map((result) => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.timedOut ? 124 : Number(result.code ?? 127),
      })),
      Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
    );

  const toReady = (running: RunningHost): DeviceHost.DeviceHostReady => ({
    hub: { origin: running.hub.origin } satisfies DeviceHost.DeviceHubEndpoint,
    devices: makeDeviceHubOperations({
      hostId,
      origin: running.hub.origin,
      http: httpClient,
      run,
      nodePath: running.hub.nodePath,
      fallbackBootCoordinator,
      platformAvailable: (platform) =>
        platform === "ios"
          ? platformAvailability("ios").pipe(Effect.map((availability) => availability.available))
          : currentSdk.pipe(Effect.map((sdk) => androidSdkReason(sdk) === null)),
      androidAvdmanagerAvailable: currentSdk.pipe(Effect.map((sdk) => sdk.avdmanager)),
      inspectLocalAndroidAvds: currentLocalAvds,
    }),
    nodePath: running.hub.nodePath,
    run,
    helpers: running.helpers,
    ...(running.agentDevice
      ? { releaseAgentSession: releaseAgentDeviceSession(httpClient, running.agentDevice) }
      : {}),
  });

  const createVirtualDevice: NonNullable<DeviceHost.DeviceHost["Service"]["createVirtualDevice"]> =
    Effect.fn("LocalDeviceHost.createVirtualDevice")(function* (input: {
      readonly platform: "android";
      readonly profile: DefaultAndroidDeviceProfile;
    }) {
      const [sdk, javaHome] = yield* Effect.all([currentSdk, currentJavaHome]);
      const androidCli =
        sdk.androidCli ??
        (yield* resolveAndroidCli({ includePath: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.Platform, hostPlatform),
        ));
      if (!androidCli) {
        return yield* new DevicePlatformUnavailableError({
          hostId,
          platform: "android",
          reason:
            "Android CLI was not found on this machine. Install the Android CLI or create a virtual device in Android Studio's Device Manager.",
        });
      }
      const env = deviceHostEnvironment(environment, sdk.root, hostPlatform, path, javaHome);
      const args = [...(sdk.root ? ["--sdk", sdk.root] : []), "emulator", "create", input.profile];
      const result = yield* runner
        .run({
          command: androidCli,
          args,
          cwd: workingDirectory,
          env,
          timeout: Duration.millis(CREATE_VIRTUAL_DEVICE_TIMEOUT_MS),
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({
                operation: "createVirtualDevice",
                reason: "command_failed",
                cause,
              }),
          ),
        );
      if (result.timedOut) {
        return yield* new DeviceOperationError({
          operation: "createVirtualDevice",
          reason: "command_failed",
          exitCode: 124,
          cause: "Timed out while creating the Android virtual device.",
        });
      }
      if (result.code !== 0) {
        const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
        return yield* new DeviceOperationError({
          operation: "createVirtualDevice",
          reason: "command_failed",
          ...(result.code === null ? {} : { exitCode: Number(result.code) }),
          cause: detail || `android emulator create ${input.profile} failed.`,
        });
      }
    });

  const current: DeviceHost.DeviceHost["Service"]["current"] = Ref.get(runningRef).pipe(
    Effect.map((running) => (running ? toReady(running) : null)),
  );

  const stopAgent: DeviceHost.DeviceHost["Service"]["stopAgent"] = startLock.withPermits(1)(
    Effect.gen(function* () {
      yield* stopAgentDeviceDaemon;
      yield* Ref.update(runningRef, (running) =>
        running ? { ...running, agentDevice: null } : running,
      );
    }),
  );

  const stop: DeviceHost.DeviceHost["Service"]["stop"] = startLock.withPermits(1)(
    Effect.gen(function* () {
      const running = yield* Ref.getAndSet(runningRef, null);
      // Hub cleanup waits for its exit unbounded; it must not strand the detached agent daemon.
      yield* Effect.all(
        [
          stopHub(running?.hub).pipe(
            Effect.andThen(fs.remove(hubStatePath(), { force: true }).pipe(Effect.ignore)),
          ),
          stopAgentDeviceDaemon,
        ],
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

  yield* Effect.addFinalizer(() => stop);

  const setSupervision: DeviceHost.DeviceHost["Service"]["setSupervision"] = (supervision) =>
    Ref.set(supervisionRef, supervision);

  const host: DeviceHost.DeviceHost["Service"] = {
    id: hostId,
    label: LOCAL_DEVICE_HOST_LABEL,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady,
    current,
    createVirtualDevice,
    setSupervision,
    stopAgent,
    stop,
  };
  return host;
});

export const layer = Layer.effect(DeviceHost.DeviceHost, make());

export const __testing = {
  AgentDeviceDaemonFile,
  androidSdk,
  resolveJavaHome,
  resolveAndroidCli,
  inspectLocalAndroidAvds,
  platformReason,
  deviceHostEnvironment,
  hubEnvironment,
};
