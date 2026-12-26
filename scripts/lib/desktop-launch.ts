// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright-core";

export interface IsolatedDesktopDirs {
  readonly rootDir: string;
  readonly t3Home: string;
  readonly stateDir: string;
  readonly userDataDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
}

export interface SyntheticClubUser {
  readonly name: string;
  readonly avatarUrl?: string | null;
}

export interface DesktopDiagnostics {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly mainStderrLines: string[];
  readonly crashed: () => boolean;
}

const DESKTOP_STDERR_ERROR_PATTERNS: readonly RegExp[] = [
  /sandbox_extension_issue_file_to_process/i,
  /Persistent cache error:/i,
  /Club failed to start/i,
  /This Club data directory is unavailable/i,
  /DesktopDevelopmentBackendPortRequiredError/i,
  /UnhandledPromiseRejection/i,
  /Uncaught Exception/i,
];

const INHERITED_ENV_KEYS_TO_STRIP: readonly string[] = [
  "ELECTRON_RUN_AS_NODE",
  "VITE_DEV_SERVER_URL",
  "T3CODE_PORT",
  "T3CODE_HOST",
  "T3CODE_LAN",
  "T3CODE_DESKTOP_LAN_HOST",
  "T3CODE_DESKTOP_HTTPS_ENDPOINTS",
  "CLUB_HUB_URL",
  "CLUB_HUB_TOKEN",
  "CLUB_HUB_TOKEN_FILE",
  "CLUB_HUB_NODE_ENDPOINTS",
  "CLUB_HUB_NODE_PAIRING_URL",
  "CLUB_HUB_RESOURCE",
  "CLUB_HUB_REQUIRED_SCOPE",
];

const LEGACY_LOCAL_STORAGE_MARKER = "v1-local-storage-imported";
const DEFAULT_ONBOARDING_COMPLETED_AT = "2026-01-01T00:00:00.000Z";
const DEFAULT_SYNTHETIC_CLUB_USER: Required<SyntheticClubUser> = {
  name: "Isolated desktop verify",
  avatarUrl: null,
};
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launch helper has no Effect runtime.
export const HOST_PLATFORM = NodeOS.platform();

export function createIsolatedDesktopDirs(prefix = "t3-desktop-isolated-"): IsolatedDesktopDirs {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  const t3Home = NodePath.join(rootDir, "t3");
  const stateDir = NodePath.join(t3Home, "userdata");
  const userDataDir = NodePath.join(rootDir, "user-data");
  const xdgConfigHome = NodePath.join(rootDir, ".config");
  const xdgDataHome = NodePath.join(rootDir, ".local/share");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.mkdirSync(userDataDir, { recursive: true });
  // Prevent DesktopLegacyLocalStorage from importing V1 drafts out of real Application Support.
  NodeFS.writeFileSync(NodePath.join(userDataDir, LEGACY_LOCAL_STORAGE_MARKER), "", "utf8");
  return {
    rootDir,
    t3Home,
    stateDir,
    userDataDir,
    xdgConfigHome,
    xdgDataHome,
  };
}

export function buildIsolatedDesktopEnv(
  dirs: IsolatedDesktopDirs,
  options: {
    readonly baseEnv?: NodeJS.ProcessEnv;
    readonly devServerUrl?: string;
    readonly backendPort?: number;
  } = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.baseEnv ?? process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  // Keep real HOME so macOS login keychain / seatbelt sandbox stay valid;
  // strip inherited dev/network/Hub config and isolate Club state + userData explicitly.
  for (const key of INHERITED_ENV_KEYS_TO_STRIP) {
    delete env[key];
  }

  env.XDG_CONFIG_HOME = dirs.xdgConfigHome;
  env.XDG_DATA_HOME = dirs.xdgDataHome;
  env.T3CODE_HOME = dirs.t3Home;
  env.T3CODE_DESKTOP_USER_DATA_DIR = dirs.userDataDir;
  env.T3CODE_TELEMETRY_ENABLED = "false";
  env.T3CODE_DISABLE_AUTO_UPDATE = "true";
  env.CLUB_HUB_DISABLED = "true";

  if (options.devServerUrl !== undefined) {
    env.VITE_DEV_SERVER_URL = options.devServerUrl;
  }
  if (options.backendPort !== undefined) {
    env.T3CODE_PORT = String(options.backendPort);
  }
  return env;
}

export function buildIsolatedDesktopArgs(options: {
  readonly appDir?: string;
  readonly userDataDir: string;
  readonly cdpPort?: number;
  readonly noSandbox?: boolean;
  readonly platform?: NodeJS.Platform;
}): string[] {
  const platform = options.platform ?? HOST_PLATFORM;
  const useNoSandbox = options.noSandbox ?? platform === "linux";
  return [
    ...(options.appDir ? [NodePath.resolve(options.appDir)] : []),
    `--user-data-dir=${NodePath.resolve(options.userDataDir)}`,
    ...(options.cdpPort !== undefined ? [`--remote-debugging-port=${options.cdpPort}`] : []),
    ...(useNoSandbox ? ["--no-sandbox"] : []),
  ];
}

export function seedClientSettingsOnboardingCompleted(
  stateDir: string,
  completedAt = DEFAULT_ONBOARDING_COMPLETED_AT,
): void {
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "client-settings.json"),
    `${JSON.stringify({ onboardingCompletedAt: completedAt }, null, 2)}\n`,
    "utf8",
  );
}

export function resolveLocalElectronExecutable(repoRoot: string): string {
  const desktopDir = NodePath.join(repoRoot, "apps/desktop");
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(desktopDir, "scripts/ensure-electron-runtime.mjs")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  if (result.status !== 0) {
    throw new Error(
      `ensure-electron-runtime.mjs failed with exit code ${result.status ?? "unknown"}.`,
    );
  }
  const requireFromDesktop = NodeModule.createRequire(NodePath.join(desktopDir, "package.json"));
  const resolved: unknown = requireFromDesktop("electron");
  if (typeof resolved !== "string" || resolved.length === 0) {
    throw new Error("Could not resolve local Electron executable from apps/desktop.");
  }
  return resolved;
}

export function findAvailableLoopbackPort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine allocated loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

export async function installSyntheticClubAuthSession(
  app: ElectronApplication,
  user: SyntheticClubUser = DEFAULT_SYNTHETIC_CLUB_USER,
): Promise<void> {
  const session = {
    status: "authenticated" as const,
    user: {
      name: user.name,
      avatarUrl: user.avatarUrl ?? null,
    },
  };
  await app.evaluate(({ ipcMain }, injected) => {
    const channel = "desktop:get-club-auth-session";
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, () => injected);
  }, session);
}

export function attachDesktopDiagnostics(
  child: NodeChildProcess.ChildProcess,
): DesktopDiagnostics & {
  readonly attachPage: (page: Page) => void;
} {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mainStderrLines: string[] = [];
  let crashed = false;
  let stderrBuffer = "";

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuffer += chunk;
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) {
        mainStderrLines.push(line);
      }
    }
  });
  child.stderr?.on("end", () => {
    if (stderrBuffer.trim().length > 0) {
      mainStderrLines.push(stderrBuffer.trim());
      stderrBuffer = "";
    }
  });

  return {
    consoleErrors,
    pageErrors,
    mainStderrLines,
    crashed: () => crashed,
    attachPage(page: Page) {
      page.on("console", (message) => {
        if (message.type() === "error") {
          consoleErrors.push(message.text());
        }
      });
      page.on("pageerror", (error) => {
        pageErrors.push(error.stack ?? error.message);
      });
      page.on("crash", () => {
        crashed = true;
      });
    },
  };
}

export function detectDesktopStderrErrors(lines: readonly string[]): string[] {
  return lines.filter((line) =>
    DESKTOP_STDERR_ERROR_PATTERNS.some((pattern) => pattern.test(line)),
  );
}

export function saveDesktopFailureLogs(stateDir: string, artifactsDir: string): string | null {
  const logsDir = NodePath.join(stateDir, "logs");
  if (!NodeFS.existsSync(logsDir)) {
    return null;
  }
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  NodeFS.cpSync(logsDir, NodePath.join(artifactsDir, "logs"), { recursive: true });
  const serverLog = NodePath.join(logsDir, "server-child.log");
  if (!NodeFS.existsSync(serverLog)) {
    return null;
  }
  return NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n");
}

export async function closeDesktopAppSafely(
  app: ElectronApplication | undefined,
  options: {
    readonly childProcess?: NodeChildProcess.ChildProcess;
    readonly timeoutMs?: number;
  } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  let child = options.childProcess;
  if (!child && app) {
    try {
      child = app.process();
    } catch {
      // Playwright drops the process handle once Electron has already exited.
      child = undefined;
    }
  }
  if (!app && !child) return;

  const isExited = () =>
    child !== undefined && (child.exitCode !== null || child.signalCode !== null);

  if (!isExited()) {
    const closed = app ? app.close().catch(() => {}) : Promise.resolve();
    const exited =
      child === undefined
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            if (isExited()) {
              resolve();
              return;
            }
            child.once("exit", () => resolve());
          });
    await Promise.race([
      Promise.all([closed, exited]),
      NodeTimersPromises.setTimeout(timeoutMs, undefined, { ref: false }),
    ]);
  }

  if (child !== undefined && !isExited()) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process exited before SIGKILL was delivered.
    }
  }
}
