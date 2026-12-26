import { describe, expect, it, vi } from "vite-plus/test";

import { detectEgoLite, EGO_LITE_EXECUTABLE } from "./EgoLiteBrowser.ts";

const HOME = "/Users/tester";
const USER_APP = `${HOME}/Applications/ego lite.app/Contents/MacOS/ego lite`;
const LOCAL_CLI = `${HOME}/.local/bin/ego-browser`;
const BREW_CLI = "/opt/homebrew/bin/ego-browser";

const probeFor =
  (...executables: ReadonlyArray<string>) =>
  (path: string) =>
    Promise.resolve(executables.includes(path));

describe("detectEgoLite", () => {
  it.each([
    {
      name: "macOS with system app and ~/.local/bin CLI absent from PATH",
      platform: "darwin" as const,
      env: { PATH: "/usr/bin:/bin" },
      probe: probeFor(EGO_LITE_EXECUTABLE, LOCAL_CLI),
      expected: LOCAL_CLI,
    },
    {
      name: "macOS with ~/Applications app and PATH CLI",
      platform: "darwin" as const,
      env: { PATH: "/opt/homebrew/bin:/usr/bin" },
      probe: probeFor(USER_APP, BREW_CLI),
      expected: BREW_CLI,
    },
    {
      name: "macOS with app installed but ego-browser CLI missing",
      platform: "darwin" as const,
      env: { PATH: "/opt/homebrew/bin:/usr/bin" },
      probe: probeFor(EGO_LITE_EXECUTABLE),
      expected: null,
    },
    {
      name: "macOS with ego-browser CLI present but ego lite.app missing",
      platform: "darwin" as const,
      env: { PATH: "/opt/homebrew/bin:/usr/bin" },
      probe: probeFor(LOCAL_CLI),
      expected: null,
    },
    {
      name: "linux never matches even when paths answer",
      platform: "linux" as const,
      env: { PATH: "/opt/homebrew/bin" },
      probe: probeFor(EGO_LITE_EXECUTABLE, BREW_CLI),
      expected: null,
    },
    {
      name: "win32 never matches even when paths answer",
      platform: "win32" as const,
      env: { PATH: "/opt/homebrew/bin" },
      probe: probeFor(EGO_LITE_EXECUTABLE, BREW_CLI),
      expected: null,
    },
  ])("$name", async ({ platform, env, probe, expected }) => {
    expect(await detectEgoLite(platform, { probe, env, homedir: HOME })).toBe(expected);
  });

  it("does not probe disk on non-macOS platforms", async () => {
    const probe = vi.fn(probeFor(EGO_LITE_EXECUTABLE, LOCAL_CLI));
    expect(await detectEgoLite("linux", { probe, homedir: HOME })).toBeNull();
    expect(await detectEgoLite("win32", { probe, homedir: HOME })).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});
