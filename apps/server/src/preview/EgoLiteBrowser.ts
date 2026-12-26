// @effect-diagnostics nodeBuiltinImport:off - Probed from host environment checks outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * Local ego lite native TaskSpace mode requires both the ego lite app bundle and its
 * `ego-browser` CLI so agents can open isolated TaskSpaces inside the user's running
 * ego lite window instead of spawning a separate Playwright browser process.
 */
export const EGO_LITE_EXECUTABLE = "/Applications/ego lite.app/Contents/MacOS/ego lite";
const EGO_LITE_CLI_NAME = "ego-browser";

export type ExecutableProbe = (path: string) => Promise<boolean>;

export interface DetectEgoLiteOptions {
  readonly probe?: ExecutableProbe;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: string;
}

const isExecutable: ExecutableProbe = (path) =>
  NodeFSP.access(path, NodeFS.constants.X_OK).then(
    () => true,
    () => false,
  );

const unique = (paths: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(paths)];

const firstExecutable = async (
  candidates: ReadonlyArray<string>,
  probe: ExecutableProbe,
): Promise<string | null> => {
  for (const candidate of candidates) {
    if (await probe(candidate)) return candidate;
  }
  return null;
};

/** Returns the executable `ego-browser` CLI path when both ego lite.app and `ego-browser` are installed on macOS. */
export const detectEgoLite = async (
  platform: NodeJS.Platform,
  options: DetectEgoLiteOptions = {},
): Promise<string | null> => {
  if (platform !== "darwin") return null;
  const probe = options.probe ?? isExecutable;
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? NodeOS.homedir();

  const appCandidates = unique([
    EGO_LITE_EXECUTABLE,
    NodePath.join(homedir, "Applications", "ego lite.app", "Contents", "MacOS", "ego lite"),
  ]);
  if ((await firstExecutable(appCandidates, probe)) === null) return null;

  const pathDirs = (env.PATH ?? "")
    .split(NodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // GUI-launched macOS apps often omit ~/.local/bin from PATH even though ego lite registers ego-browser there.
  const cliCandidates = unique([
    ...pathDirs.map((dir) => NodePath.join(dir, EGO_LITE_CLI_NAME)),
    NodePath.join(homedir, ".local", "bin", EGO_LITE_CLI_NAME),
  ]);
  return firstExecutable(cliCandidates, probe);
};
