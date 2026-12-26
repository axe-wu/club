// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- 通过真实 HTTP、临时归档文件与 sh -n 校验无界面机器接入流程。
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  HubComputerEnrollmentResult,
  HubComputerEnrollResult,
  HubComputerListResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import {
  createHeadlessRuntimeArchiveCache,
  renderPosixHeadlessInstallScript,
  renderWindowsHeadlessInstallScript,
  resolvePublicHubBaseUrl,
} from "./headlessRuntime.ts";
import { expectJson, hubClient, openNode, withHub } from "./server.testFixture.ts";

describe("headlessRuntime scripts and URL resolution", () => {
  it("resolves public Hub URL from explicit override, hubResource, or validated forwarded headers", () => {
    expect(
      resolvePublicHubBaseUrl(
        { headers: { host: "127.0.0.1:4300" }, url: "/api/hub/computers/install.sh" },
        { publicHubBaseUrl: "https://club.example.test/club/" },
      ),
    ).toBe("https://club.example.test/club");

    expect(
      resolvePublicHubBaseUrl(
        { headers: { host: "127.0.0.1:4300" }, url: "/api/hub/computers/install.sh" },
        { hubResource: "https://club.example.test/club/api/hub" },
      ),
    ).toBe("https://club.example.test/club");

    expect(
      resolvePublicHubBaseUrl({
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "staging.example.test",
        },
        url: "/club/api/hub/computers/install.sh",
      }),
    ).toBe("https://staging.example.test/club");

    // Rejects spoofed X-Forwarded-Host containing path/userinfo/fragment injection.
    expect(
      resolvePublicHubBaseUrl({
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example/hijack#",
          host: "127.0.0.1:4300",
        },
        url: "/api/hub/computers/install.sh",
      }),
    ).toBe("https://127.0.0.1:4300");
  });

  it("renders a valid POSIX sh install script with preflight checks, SHA-256 verification, safe PID checks, and rollback", () => {
    const script = renderPosixHeadlessInstallScript("https://club.example.test/club");
    const syntax = NodeChildProcess.spawnSync("sh", ["-n"], {
      input: script,
      encoding: "utf8",
    });
    expect(syntax.status, syntax.stderr).toBe(0);
    expect(script).toContain("HUB_URL='https://club.example.test/club'");
    expect(script.indexOf("import('node:sqlite')")).toBeLessThan(
      script.indexOf("/api/hub/computers/enroll"),
    );
    expect(script).toContain("x-club-runtime-sha256");
    expect(script).toContain("--ignore-scripts --engine-strict=false");
    expect(script).toContain("apply-overlays.mjs");
    expect(script).toContain("is_our_server_pid");
    expect(script).toContain("restart.sh");
    expect(script).toContain("data/owners/");
    expect(script).toContain("config.json");
    expect(script).toContain(".hub-confirmed");
    expect(script).toContain(".runtime-tokens");
    expect(script).toContain("readFileSync(0");
    expect(script).not.toContain("read_existing_config_field");
    expect(script).toContain("CLUB_HUB_TOKEN_FILE");
    expect(script).not.toContain("sleep 0.25");
    expect(script).not.toContain("--port 0");
  });

  it("renders a Windows PowerShell install script with integrity checks, SID ACLs, safe PID stop, quoted args, and overlays", () => {
    const script = renderWindowsHeadlessInstallScript("https://club.example.test/club");
    expect(script).toContain("'https://club.example.test/club'");
    expect(script.indexOf("import('node:sqlite')")).toBeLessThan(
      script.indexOf("/api/hub/computers/enroll"),
    );
    expect(script).toContain("x-club-runtime-sha256");
    expect(script).toContain("--ignore-scripts --engine-strict=false");
    expect(script).toContain("apply-overlays.mjs");
    expect(script).toContain("WindowsIdentity");
    expect(script).toContain("Remove-Item -Force $AutoSwitch");
    expect(script).toContain("Remove-Item -Force $Rejected");
    expect(script).toContain("Remove-Item -Recurse -Force $AutoPrevious");
    expect(script).toContain("(OI)(CI)F");
    expect(script).toContain("Refusing to continue.");
    expect(script).toContain("Refusing to start.");
    expect(script).not.toContain('Write-Warning "[club] Could not restrict ACL');
    expect(script).toContain(
      "Set-RestrictedOwnerAcl -Path $Path -IsDirectory $false -DeleteOnFailure $false",
    );
    expect(
      script.indexOf(
        "Set-RestrictedOwnerAcl -Path $Path -IsDirectory $false -DeleteOnFailure $false",
      ),
    ).toBeLessThan(
      script.indexOf("[System.IO.File]::Replace($TmpPath, $Path, [NullString]::Value"),
    );
    expect(script).not.toContain("[System.IO.File]::Replace($TmpPath, $Path, $null");
    expect(script).not.toContain("Set-RestrictedOwnerAcl -Path $InstallDir");
    expect(script).not.toContain("Set-RestrictedOwnerAcl -Path $ParentDir");
    expect(script).not.toContain("Get-ChildItem -Path $RuntimeTokensDir");
    expect(script).toContain("server.token-file");
    expect(script).toContain("TokenConsumed");
    expect(script).toContain("Wait-Process");
    expect(script).toContain("restart.ps1");
    expect(script).toContain("data/owners/");
    expect(script).toContain("config.json");
    expect(script).toContain(".hub-confirmed");
    expect(script).toContain(".runtime-tokens");
    expect(script).toContain("Format-ClubServerArgumentString");
    expect(script).not.toContain("Start-Process -FilePath $NodeExe -ArgumentList @(");
    expect(script).toContain("CLUB_HUB_TOKEN_FILE");
    expect(script).not.toContain("--port 0");

    // Extract embedded start.ps1, stop.ps1, and restart.ps1 here-strings for parser checks.
    const embeddedScripts = Array.from(script.matchAll(/@'\n([\s\S]*?)\n'@/g), (m) => m[1] ?? "");
    expect(embeddedScripts).toHaveLength(3);

    // Guard against unbraced $Var: inside double-quoted PowerShell strings (parsed as scope modifier).
    for (const candidate of [script, ...embeddedScripts]) {
      const invalidScopeRefs = Array.from(
        candidate.matchAll(
          /"[^"\n]*\$(?!env:|global:|script:|local:|private:|using:)([A-Za-z_][A-Za-z0-9_]*):/g,
        ),
      );
      expect(invalidScopeRefs).toEqual([]);
    }

    // When PowerShell is available (e.g. CI runners or local pwsh), validate AST with the real Parser.
    const pwshProbe = NodeChildProcess.spawnSync("pwsh", ["--version"], { encoding: "utf8" });
    if (pwshProbe.status === 0) {
      const parseChecks = [
        { name: "install.ps1", content: script },
        { name: "start.ps1", content: embeddedScripts[0]! },
        { name: "stop.ps1", content: embeddedScripts[1]! },
        { name: "restart.ps1", content: embeddedScripts[2]! },
      ];
      for (const item of parseChecks) {
        const res = NodeChildProcess.spawnSync(
          "pwsh",
          [
            "-NoLogo",
            "-NoProfile",
            "-Command",
            "$src = [Console]::In.ReadToEnd(); $tokens = $null; $errors = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }",
          ],
          { input: item.content, encoding: "utf8" },
        );
        expect(res.status, `${item.name} PowerShell parse errors:\n${res.stderr}`).toBe(0);
      }

      // Exercise the rendered Write-AtomicFile function in pwsh for both overwrite success and ACL-denied preservation.
      const writeAtomicMatch = script.match(/function Write-AtomicFile\([\s\S]*?\n\}/);
      expect(writeAtomicMatch).not.toBeNull();
      const psTempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hub-ps-atomic-"));
      try {
        const cfgPath = NodePath.join(psTempDir, "config.json");
        NodeFS.writeFileSync(cfgPath, '{"version":1,"token":"old-token"}\n', "utf8");
        const harness = [
          "$ErrorActionPreference = 'Stop'",
          "$script:DenyDestAcl = $false",
          "$script:AclCalls = @()",
          "function Set-RestrictedOwnerAcl([string]$Path, [bool]$IsDirectory = $false, [bool]$DeleteOnFailure = $false) {",
          '  $script:AclCalls += "$Path|$DeleteOnFailure"',
          "  if ($script:DenyDestAcl -and -not $DeleteOnFailure) {",
          "    throw 'ACL denied'",
          "  }",
          "}",
          writeAtomicMatch![0],
          `$target = '${cfgPath.replace(/'/g, "''")}'`,
          'Write-AtomicFile -Path $target -Content \'{"version":1,"token":"new-token"}\' -RestrictAcl $true',
          "$afterOk = [System.IO.File]::ReadAllText($target)",
          'if ($afterOk -ne \'{"version":1,"token":"new-token"}\') { throw "Unexpected overwritten content: $afterOk" }',
          "$script:DenyDestAcl = $true",
          "$failed = $false",
          "try {",
          '  Write-AtomicFile -Path $target -Content \'{"version":1,"token":"blocked-token"}\' -RestrictAcl $true',
          "} catch { $failed = $true }",
          "if (-not $failed) { throw 'Expected Write-AtomicFile to fail when destination ACL check fails' }",
          "$afterDenied = [System.IO.File]::ReadAllText($target)",
          'if ($afterDenied -ne \'{"version":1,"token":"new-token"}\') { throw "Original config was not preserved: $afterDenied" }',
          `$leftovers = @(Get-ChildItem -Path '${psTempDir.replace(/'/g, "''")}' -Filter 'config.json.tmp.*')`,
          'if ($leftovers.Count -ne 0) { throw "Temp files left behind: $($leftovers.Count)" }',
        ].join("\n");
        const execRes = NodeChildProcess.spawnSync(
          "pwsh",
          ["-NoLogo", "-NoProfile", "-Command", "-"],
          { input: harness, encoding: "utf8" },
        );
        expect(execRes.status, `Write-AtomicFile pwsh test failed:\n${execRes.stderr}`).toBe(0);
      } finally {
        NodeFS.rmSync(psTempDir, { recursive: true, force: true });
      }
    }
  });

  it("atomically isolates owner configs, refuses incomplete startup config, and preserves last-confirmed runtime across chained upgrades", async () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hub-headless-exec-"));
    const installDir = NodePath.join(tempDir, "install dir");
    const fakeBinDir = NodePath.join(tempDir, "fake-bin");
    const runtimeSrcDir = NodePath.join(tempDir, "runtime-src");
    const archivePath = NodePath.join(tempDir, "runtime.tar.gz");
    let runtimeMode: "connected" | "pending" | "crash" = "connected";
    let runtimeVersionTag = "v1";
    let failRuntimeDownload = false;
    let enrollUserId = "user-alice";

    const stopInstalledServer = () => {
      const pidFile = NodePath.join(installDir, "server.pid");
      if (!NodeFS.existsSync(pidFile)) return;
      const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
      }
    };

    const buildArchive = (versionTag: string, mode: "connected" | "pending" | "crash") => {
      NodeFS.rmSync(runtimeSrcDir, { recursive: true, force: true });
      NodeFS.mkdirSync(NodePath.join(runtimeSrcDir, "dist"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(runtimeSrcDir, "package.json"),
        JSON.stringify({ name: "fake-headless-runtime", version: "0.0.1" }),
      );
      NodeFS.writeFileSync(NodePath.join(runtimeSrcDir, "version.txt"), versionTag);
      NodeFS.writeFileSync(
        NodePath.join(runtimeSrcDir, "dist", "bin.mjs"),
        mode === "crash"
          ? `console.error("fatal startup crash"); process.exit(1);\n`
          : [
              `import fs from "node:fs";`,
              `import path from "node:path";`,
              `const idx = process.argv.indexOf("--base-dir");`,
              `const baseDir = idx >= 0 ? process.argv[idx + 1] : "";`,
              `fs.mkdirSync(path.join(baseDir, "userdata"), { recursive: true });`,
              `const token = fs.readFileSync(process.env.CLUB_HUB_TOKEN_FILE || "", "utf8");`,
              `fs.writeFileSync(path.join(baseDir, "userdata", "started.txt"), token);`,
              `fs.writeFileSync(path.join(baseDir, "userdata", "token-path.txt"), process.env.CLUB_HUB_TOKEN_FILE || "");`,
              mode === "connected"
                ? `console.log("Club Hub 节点已连接");`
                : `console.log("connecting...");`,
              `setInterval(() => {}, 10_000);`,
            ].join("\n"),
      );
      const tar = NodeChildProcess.spawnSync(
        "tar",
        ["-czf", archivePath, "-C", runtimeSrcDir, "."],
        {
          encoding: "utf8",
        },
      );
      expect(tar.status, tar.stderr).toBe(0);
      const bytes = NodeFS.readFileSync(archivePath);
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      return { bytes, sha256 };
    };

    NodeFS.mkdirSync(fakeBinDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fakeBinDir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Seed legacy flat data directory without hub-user-id to verify unknown legacy owner is isolated.
    NodeFS.mkdirSync(NodePath.join(installDir, "data", "userdata"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(installDir, "data", "userdata", "legacy-secret.txt"),
      "legacy-owner-data",
    );

    const server = NodeHttp.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/hub/computers/enroll") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token: `tok_${enrollUserId}`,
            expiresAt: "2030-01-01T00:00:00.000Z",
            userId: enrollUserId,
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/api/hub/computers/runtime.tar.gz") {
        if (failRuntimeDownload) {
          res.writeHead(500).end("download unavailable");
          return;
        }
        const { bytes, sha256 } = buildArchive(runtimeVersionTag, runtimeMode);
        res.writeHead(200, {
          "content-type": "application/gzip",
          "x-club-runtime-sha256": sha256,
        });
        res.end(bytes);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("failed to bind stub server");
    const hubOrigin = `http://127.0.0.1:${address.port}`;
    const script = renderPosixHeadlessInstallScript(hubOrigin);

    const runInstall = (envOverrides: Record<string, string>) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = NodeChildProcess.spawn("sh", ["-s"], {
          env: {
            ...process.env,
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            CLUB_HEADLESS_DIR: installDir,
            CLUB_HEADLESS_CONNECT_WAIT_SECONDS: "1",
            ...envOverrides,
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(script);
      });

    const readAtomicConfig = () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(installDir, "config.json"), "utf8")) as {
        hubUrl: string;
        token: string;
        userId: string | null;
        dataRel: string;
      };

    try {
      // 0) Legacy installation upgrade with download failure: legacy hub-token/hub-url and legacy
      //    start.sh MUST stay intact so the existing installation can still restart.
      NodeFS.writeFileSync(NodePath.join(installDir, "hub-token"), "tok_legacy_owner");
      NodeFS.writeFileSync(NodePath.join(installDir, "hub-url"), hubOrigin);
      const legacyStartSh = NodePath.join(installDir, "start.sh");
      NodeFS.writeFileSync(
        legacyStartSh,
        '#!/bin/sh\nset -eu\ntest -s "$(dirname "$0")/hub-token"\ntest -s "$(dirname "$0")/hub-url"\n',
        { mode: 0o700 },
      );
      failRuntimeDownload = true;
      const failedDownload = await runInstall({ CLUB_ENROLL_CODE: "" });
      expect(failedDownload.status).not.toBe(0);
      expect(NodeFS.existsSync(NodePath.join(installDir, "hub-token"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(installDir, "hub-url"))).toBe(true);
      expect(NodeChildProcess.spawnSync(legacyStartSh, { encoding: "utf8" }).status).toBe(0);
      failRuntimeDownload = false;

      // 1) Enroll Alice with v1 (connected): atomic config.json created, legacy files cleaned only
      //    after Hub connection succeeds, and per-process token file is isolated under .runtime-tokens.
      enrollUserId = "user-alice";
      runtimeVersionTag = "v1";
      runtimeMode = "connected";
      const stale = [".auto-switch", ".auto-rejected", "runtime.auto-prev"].map((name) =>
        NodePath.join(installDir, name),
      );
      NodeFS.writeFileSync(stale[0]!, "interrupted");
      NodeFS.writeFileSync(stale[1]!, "old");
      const previousDist = NodePath.join(stale[2]!, "dist");
      NodeFS.mkdirSync(previousDist, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(previousDist, "bin.mjs"), "process.exit(1)");
      const run1 = await runInstall({ CLUB_ENROLL_CODE: "cme_alice_1" });
      expect(run1.status, `${run1.stdout}\n${run1.stderr}`).toBe(0);
      expect(stale.filter((path) => NodeFS.existsSync(path))).toEqual([]);
      const aliceCfg = readAtomicConfig();
      expect(aliceCfg.userId).toBe("user-alice");
      expect(aliceCfg.token).toBe("tok_user-alice");
      expect(aliceCfg.dataRel).toMatch(/^data\/owners\/[0-9a-f]{32}$/);
      expect(NodeFS.existsSync(NodePath.join(installDir, "hub-token"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(installDir, "data-dir"))).toBe(false);
      expect(
        NodeFS.readFileSync(
          NodePath.join(installDir, aliceCfg.dataRel, "userdata", "started.txt"),
          "utf8",
        ),
      ).toBe("tok_user-alice");
      expect(
        NodeFS.readFileSync(
          NodePath.join(installDir, aliceCfg.dataRel, "userdata", "token-path.txt"),
          "utf8",
        ),
      ).toMatch(/\/\.runtime-tokens\/token\.\d+$/);
      expect(
        NodeFS.readFileSync(
          NodePath.join(installDir, "data", "userdata", "legacy-secret.txt"),
          "utf8",
        ),
      ).toBe("legacy-owner-data");
      NodeFS.writeFileSync(
        NodePath.join(installDir, aliceCfg.dataRel, "userdata", "alice-only.txt"),
        "alice-secret",
      );

      // 2) Switch to Bob with v2 (pending/unconfirmed): Bob gets isolated dir AND v1 is kept in runtime.prev.
      enrollUserId = "user-bob";
      runtimeVersionTag = "v2";
      runtimeMode = "pending";
      // A manual reinstall after a failed switch must restore Alice's DB, never Bob's.
      const backup = NodePath.join(installDir, ".db-backup");
      NodeFS.mkdirSync(backup);
      NodeFS.writeFileSync(NodePath.join(backup, "statev2.sqlite"), "alice-original");
      NodeFS.writeFileSync(
        NodePath.join(installDir, ".auto-switch"),
        JSON.stringify({ dataRel: aliceCfg.dataRel, files: ["statev2.sqlite"] }),
      );
      NodeFS.copyFileSync(
        NodePath.resolve(import.meta.dirname, "../../../scripts/club-headless-supervisor.mjs"),
        NodePath.join(installDir, "club-supervisor.mjs"),
      );
      const run2 = await runInstall({ CLUB_ENROLL_CODE: "cme_bob_1" });
      expect(run2.status, `${run2.stdout}\n${run2.stderr}`).toBe(0);
      const bobCfg = readAtomicConfig();
      expect(NodeFS.existsSync(backup)).toBe(false);
      expect(
        NodeFS.readFileSync(
          NodePath.join(installDir, aliceCfg.dataRel, "userdata", "statev2.sqlite"),
          "utf8",
        ),
      ).toBe("alice-original");
      expect(
        NodeFS.existsSync(NodePath.join(installDir, bobCfg.dataRel, "userdata", "statev2.sqlite")),
      ).toBe(false);
      expect(bobCfg.userId).toBe("user-bob");
      expect(bobCfg.dataRel).not.toBe(aliceCfg.dataRel);
      expect(
        NodeFS.existsSync(NodePath.join(installDir, bobCfg.dataRel, "userdata", "alice-only.txt")),
      ).toBe(false);
      expect(
        NodeFS.readFileSync(
          NodePath.join(installDir, aliceCfg.dataRel, "userdata", "alice-only.txt"),
          "utf8",
        ),
      ).toBe("alice-secret");
      expect(NodeFS.readFileSync(NodePath.join(installDir, "runtime", "version.txt"), "utf8")).toBe(
        "v2",
      );
      expect(
        NodeFS.readFileSync(NodePath.join(installDir, "runtime.prev", "version.txt"), "utf8"),
      ).toBe("v1");

      // 3) Chained upgrade to v3 (crashes on startup) while v2 was NEVER confirmed:
      //    must keep last-confirmed v1 in runtime.prev and roll back to v1 (not unconfirmed v2).
      runtimeVersionTag = "v3";
      runtimeMode = "crash";
      const run3 = await runInstall({ CLUB_ENROLL_CODE: "" });
      expect(run3.status).not.toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(installDir, "runtime", "version.txt"), "utf8")).toBe(
        "v1",
      );
      expect(NodeFS.existsSync(NodePath.join(installDir, "runtime", ".hub-confirmed"))).toBe(true);

      // 4) Upgrade to v4 (connected): replaces v1 and cleans up runtime.prev once confirmed.
      runtimeVersionTag = "v4";
      runtimeMode = "connected";
      const run4 = await runInstall({ CLUB_ENROLL_CODE: "" });
      expect(run4.status, `${run4.stdout}\n${run4.stderr}`).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(installDir, "runtime", "version.txt"), "utf8")).toBe(
        "v4",
      );
      expect(NodeFS.existsSync(NodePath.join(installDir, "runtime", ".hub-confirmed"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(installDir, "runtime.prev"))).toBe(false);

      // 5) stop.sh cleans up the stopped process's runtime token file, and corrupted or mismatched
      //    config.json MUST refuse startup instead of opening a wrong data dir.
      const activeTokenPath = NodeFS.readFileSync(
        NodePath.join(installDir, bobCfg.dataRel, "userdata", "token-path.txt"),
        "utf8",
      );
      const alias = NodePath.join(tempDir, "alternate name");
      NodeFS.symlinkSync(installDir, alias, "dir");
      const stopped = NodeChildProcess.spawnSync(NodePath.join(alias, "stop.sh"), {
        encoding: "utf8",
      });
      expect(stopped.status, stopped.stderr).toBe(0);
      expect(stopped.stdout).toContain("Stopped PID");
      expect(NodeFS.existsSync(activeTokenPath)).toBe(false);
      const configPath = NodePath.join(installDir, "config.json");
      const validRaw = NodeFS.readFileSync(configPath, "utf8");
      NodeFS.writeFileSync(configPath, JSON.stringify({ ...bobCfg, userId: "user-alice" }));
      const mismatchedStart = NodeChildProcess.spawnSync(NodePath.join(installDir, "start.sh"), {
        encoding: "utf8",
      });
      expect(mismatchedStart.status).not.toBe(0);
      expect(mismatchedStart.stderr).toContain("mismatch");

      NodeFS.writeFileSync(
        configPath,
        JSON.stringify({ hubUrl: bobCfg.hubUrl, token: bobCfg.token }),
      );
      const incompleteStart = NodeChildProcess.spawnSync(NodePath.join(installDir, "start.sh"), {
        encoding: "utf8",
      });
      expect(incompleteStart.status).not.toBe(0);
      expect(incompleteStart.stderr).toContain("Incomplete");
      NodeFS.writeFileSync(configPath, validRaw);
    } finally {
      stopInstalledServer();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Hub headless computer enrollment endpoints", () => {
  it("mints single-use enrollment codes, enforces node session scope, and serves runtime.tar.gz only to authenticated callers", async () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hub-headless-test-"));
    const archivePath = NodePath.join(tempDir, "club-server.tar.gz");
    const archiveContent = Buffer.from("club-headless-archive-fixture-bytes");
    NodeFS.writeFileSync(archivePath, archiveContent);
    const cache = createHeadlessRuntimeArchiveCache(archivePath);
    expect(cache.read()?.build).toBeUndefined();
    const meta = { sourceSha: "a".repeat(40), sequence: 18, schema: "b".repeat(64) };
    NodeFS.writeFileSync(
      archivePath + ".json",
      JSON.stringify({
        ...meta,
        sha256: NodeCrypto.createHash("sha256").update(archiveContent).digest("hex"),
      }),
    );
    expect(JSON.parse(cache.read()?.build ?? "null")).toEqual(meta);
    const prevArchiveEnv = process.env.HUB_HEADLESS_RUNTIME_ARCHIVE;
    process.env.HUB_HEADLESS_RUNTIME_ARCHIVE = archivePath;

    try {
      await withHub(true, async ({ origin, port, session }) => {
        const alice = await session("alice");
        const http = hubClient(origin, alice.token);

        // Unauthenticated caller cannot mint an enrollment code or download runtime archive.
        const unauthMint = await fetch(`${origin}/api/hub/computers/enrollments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        expect(unauthMint.status).toBe(401);

        const unauthRuntime = await fetch(`${origin}/api/hub/computers/runtime.tar.gz`);
        expect(unauthRuntime.status).toBe(401);

        // Install scripts are accessible and embed the Hub URL.
        const shResponse = await fetch(`${origin}/api/hub/computers/install.sh`);
        expect(shResponse.status).toBe(200);
        expect(await shResponse.text()).toContain(origin);

        const psResponse = await fetch(`${origin}/api/hub/computers/install.ps1`);
        expect(psResponse.status).toBe(200);
        expect(await psResponse.text()).toContain(origin);

        // Authenticated user mints a single-use enrollment code.
        const enrollment = await expectJson(
          await http.request("/api/hub/computers/enrollments", {}),
          HubComputerEnrollmentResult,
        );
        expect(enrollment.code.startsWith("cme_")).toBe(true);

        // Target machine exchanges the code once for a dedicated node-scoped token.
        const enrollResp = await fetch(`${origin}/api/hub/computers/enroll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: enrollment.code }),
        });
        const enrolled = await expectJson(enrollResp, HubComputerEnrollResult);
        expect(enrolled.userId).toBe(alice.user.id);
        expect(enrolled.token.length).toBeGreaterThan(20);

        // Reusing the same code MUST fail (strictly single-use).
        const replayResp = await fetch(`${origin}/api/hub/computers/enroll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: enrollment.code }),
        });
        expect(replayResp.status).toBe(401);

        // Node-scoped token MUST be blocked from user-only APIs and self-renewal.
        const nodeHttp = hubClient(origin, enrolled.token);
        expect((await nodeHttp.request("/api/hub/me")).status).toBe(403);
        expect((await nodeHttp.request("/api/hub/computers/enrollments", {})).status).toBe(403);
        expect((await nodeHttp.request("/api/hub/ws-ticket", {})).status).toBe(403);
        expect((await nodeHttp.request("/api/hub/rooms")).status).toBe(403);

        // Node-scoped token CAN list memory-requests for a joined room, while answering remains Owner-only (403).
        const createdRoom = await http.request("/api/hub/rooms", {
          kind: "group",
          name: "Node Memory Check",
          visibility: "private",
          members: [],
        });
        expect(createdRoom.status).toBe(200);
        const createdRoomBody = (await createdRoom.json()) as { room: { id: string } };
        const joinedRoomId = createdRoomBody.room.id;
        expect(
          (await nodeHttp.request(`/api/hub/rooms/${joinedRoomId}/memory-requests`)).status,
        ).toBe(200);
        expect(
          (
            await nodeHttp.request(`/api/hub/rooms/${joinedRoomId}/memory-requests/req-1`, {
              decision: "confirm",
            })
          ).status,
        ).toBe(403);

        // Node-scoped token MUST be rejected on /ws/client.
        const clientWsStatus = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
            headers: { authorization: `Bearer ${enrolled.token}` },
          });
          ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
          ws.once("open", () => {
            ws.close();
            resolve(101);
          });
          ws.once("error", reject);
        });
        expect(clientWsStatus).toBe(403);

        // Enrolled node token CAN download the runtime archive and connect to /ws/node.
        const head = await fetch(`${origin}/api/hub/computers/runtime.tar.gz`, {
          method: "HEAD",
          headers: { authorization: `Bearer ${enrolled.token}` },
        });
        expect(JSON.parse(head.headers.get("x-club-runtime-build")!)).toEqual(meta);
        expect((await head.arrayBuffer()).byteLength).toBe(0);
        const runtimeResp = await fetch(`${origin}/api/hub/computers/runtime.tar.gz`, {
          headers: { authorization: `Bearer ${enrolled.token}` },
        });
        expect(runtimeResp.status).toBe(200);
        expect(runtimeResp.headers.get("x-club-runtime-sha256")).toMatch(/^[0-9a-f]{64}$/);
        expect(Buffer.from(await runtimeResp.arrayBuffer())).toEqual(archiveContent);

        const headlessNode = await openNode(port, enrolled.token);
        headlessNode.send({
          type: "node.register",
          nodeId: "linux-vps-1",
          name: "ubuntu-box",
          knownAgentIds: [],
          agents: [],
          relayCapabilities: { binary: true },
          endpoints: [`${origin}/api/hub/nodes/linux-vps-1`],
          pairingUrl: `${origin}/api/hub/nodes/linux-vps-1/pair#token=auto-pair-test`,
        });
        expect(await headlessNode.nextOf("node.registered")).toMatchObject({
          type: "node.registered",
        });

        const { computers } = await expectJson(
          await http.request("/api/hub/computers"),
          HubComputerListResult,
        );
        expect(computers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "linux-vps-1",
              name: "ubuntu-box",
              status: "online",
            }),
          ]),
        );

        // Node token can revoke itself cleanly via /api/hub/logout.
        const disconnected = headlessNode.closed();
        expect((await nodeHttp.request("/api/hub/logout", {})).status).toBe(200);
        expect((await disconnected)[0]).toBe(1008);
        expect(
          (
            await fetch(`${origin}/api/hub/computers/runtime.tar.gz`, {
              headers: { authorization: `Bearer ${enrolled.token}` },
            })
          ).status,
        ).toBe(401);

        // Rate-limits repeated anonymous enrollment attempts per client IP.
        let lastStatus = 0;
        for (let i = 0; i < 22; i += 1) {
          const resp = await fetch(`${origin}/api/hub/computers/enroll`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": "203.0.113.77",
            },
            body: JSON.stringify({ code: `cme_invalid_${i}` }),
          });
          lastStatus = resp.status;
          if (lastStatus === 429) break;
        }
        expect(lastStatus).toBe(429);
      });
    } finally {
      if (prevArchiveEnv === undefined) delete process.env.HUB_HEADLESS_RUNTIME_ARCHIVE;
      else process.env.HUB_HEADLESS_RUNTIME_ARCHIVE = prevArchiveEnv;
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
