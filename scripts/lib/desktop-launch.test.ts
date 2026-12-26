// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { buildIsolatedDesktopEnv, createIsolatedDesktopDirs } from "./desktop-launch.ts";

describe("desktop-launch isolation invariants", () => {
  it("isolates Club state and userData while preserving real HOME, blocking V1 import, and stripping inherited dev/Hub env", () => {
    const dirs = createIsolatedDesktopDirs("t3-desktop-launch-test-");
    try {
      expect(NodeFS.existsSync(dirs.stateDir)).toBe(true);
      expect(NodeFS.existsSync(dirs.userDataDir)).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(dirs.userDataDir, "v1-local-storage-imported"))).toBe(
        true,
      );

      const env = buildIsolatedDesktopEnv(dirs, {
        baseEnv: {
          HOME: "/Users/real-home",
          PATH: "/usr/bin:/bin",
          ELECTRON_RUN_AS_NODE: "1",
          VITE_DEV_SERVER_URL: "http://localhost:9999",
          T3CODE_PORT: "3773",
          T3CODE_HOST: "0.0.0.0",
          T3CODE_LAN: "1",
          T3CODE_DESKTOP_LAN_HOST: "192.168.1.5",
          T3CODE_DESKTOP_HTTPS_ENDPOINTS: "1",
          CLUB_HUB_URL: "https://hub.example.com",
          CLUB_HUB_TOKEN: "secret-token",
          CLUB_HUB_TOKEN_FILE: "/tmp/token",
          CLUB_HUB_NODE_ENDPOINTS: "https://node.example.com",
          CLUB_HUB_NODE_PAIRING_URL: "https://pair.example.com",
          CLUB_HUB_RESOURCE: "club-prod",
          CLUB_HUB_REQUIRED_SCOPE: "club:all",
        },
      });

      expect(env.HOME).toBe("/Users/real-home");
      expect(env.T3CODE_HOME).toBe(dirs.t3Home);
      expect(env.T3CODE_DESKTOP_USER_DATA_DIR).toBe(dirs.userDataDir);
      expect(env.XDG_CONFIG_HOME).toBe(dirs.xdgConfigHome);
      expect(env.XDG_DATA_HOME).toBe(dirs.xdgDataHome);
      expect(env.CLUB_HUB_DISABLED).toBe("true");
      expect(env.T3CODE_TELEMETRY_ENABLED).toBe("false");
      expect(env.T3CODE_DISABLE_AUTO_UPDATE).toBe("true");
      for (const stripped of [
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
      ]) {
        expect(env[stripped]).toBeUndefined();
      }

      const devEnv = buildIsolatedDesktopEnv(dirs, {
        baseEnv: { HOME: "/Users/real-home" },
        devServerUrl: "http://127.0.0.1:5733",
        backendPort: 41234,
      });
      expect(devEnv.VITE_DEV_SERVER_URL).toBe("http://127.0.0.1:5733");
      expect(devEnv.T3CODE_PORT).toBe("41234");
    } finally {
      NodeFS.rmSync(dirs.rootDir, { recursive: true, force: true });
    }
  });
});
