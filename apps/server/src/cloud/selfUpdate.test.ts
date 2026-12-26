import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type {
  DesktopIdleRestartLeaseRelease,
  DesktopIdleRestartLeaseRequest,
  ManagedPolicyDocument,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

interface HarnessOptions {
  readonly activity?: Parameters<typeof ServerSelfUpdate.make>[0];
  readonly mode?: "web" | "desktop";
  readonly desktopAppVersion?: string;
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly preflight?: "ready" | "blocked";
  readonly targetVersion?: string;
  readonly targetClubDatabaseMigration?: number;
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly desktopAppUpdate?: Omit<DesktopAppUpdate.DesktopAppUpdate["Service"], "cancel"> &
    Partial<Pick<DesktopAppUpdate.DesktopAppUpdate["Service"], "cancel">>;
  readonly desktopTelemetryReceiver?: Partial<
    DesktopTelemetryReceiver.DesktopTelemetryReceiver["Service"]
  >;
  readonly policy?: ManagedPolicyDocument;
}

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseHttpClient = (
  order: string[],
  urls: string[],
  beforeDownload?: Effect.Effect<void>,
  version = "1.1.0",
) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      urls.push(request.url);
      if (request.url.endsWith("/SHA256SUMS")) {
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes));
        const hex = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return HttpClientResponse.fromWeb(
          request,
          new Response(`${hex}  t3-${version}-linux-x64.tar.gz\n`),
        );
      }
      if (beforeDownload) yield* beforeDownload;
      order.push("download");
      return HttpClientResponse.fromWeb(request, new Response(archiveBytes));
    }),
  );

const makeHarness = Effect.fn("test.make_self_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-self-update-test-" });
  const order: string[] = [];
  const urls: string[] = [];
  const targetVersion = options.targetVersion ?? "1.1.0";
  const preflightProtocols: Array<string | undefined> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        if (input.command === "busctl") {
          // No user bus: the unit directory falls back to XDG_CONFIG_HOME or ~/.config.
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (input.command === "tar") {
          order.push("extract");
          const stagingDir = input.args[input.args.indexOf("-C") + 1];
          if (stagingDir === undefined) return yield* Effect.die("missing tar target");
          yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n").pipe(Effect.orDie);
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (options.preflightStarted) yield* Deferred.succeed(options.preflightStarted, undefined);
        if (options.preflightDuration !== undefined) {
          // Like the real runner, fail once the caller's timeout elapses.
          const timeout = Duration.fromInputUnsafe(input.timeout ?? "60 seconds");
          const finished = yield* Effect.sleep(options.preflightDuration).pipe(
            Effect.timeoutOption(timeout),
          );
          if (finished._tag === "None") {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command: input.command,
              argumentCount: input.args.length,
              timeoutMs: Duration.toMillis(timeout),
            });
          }
        }
        order.push("preflight");
        // Like a release, report back the launcher protocol the server named.
        const named = input.args[input.args.indexOf("--launcher-protocol") + 1];
        preflightProtocols.push(named);
        const result =
          options.preflight === "blocked"
            ? { status: "blocked", version: targetVersion, reason: "local update required" }
            : {
                status: "ready",
                version: targetVersion,
                launcherProtocol: Number(named),
                clubDatabaseMigration: options.targetClubDatabaseMigration,
              };
        return {
          stdout: JSON.stringify(result),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const managed = options.managed ?? true;
  const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
    managed,
    protocol: managed ? (options.launcherProtocol ?? SERVICE_LAUNCHER_PROTOCOL) : undefined,
    requestUpdate:
      options.requestUpdate ??
      (() =>
        Effect.sync(() => {
          order.push("accept");
          return "launcher-id";
        })),
    prepareTrial: () => Effect.undefined,
  });
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const selfUpdate = yield* ServerSelfUpdate.make(options.activity).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(DesktopAppUpdate.DesktopAppUpdate, {
      available: false,
      run: () => Effect.die("unexpected desktop app update run"),
      commit: () => Effect.die("unexpected desktop app update commit"),
      cancel: () => Effect.die("unexpected desktop app update cancellation"),
      ...options.desktopAppUpdate,
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      options.httpClient ?? releaseHttpClient(order, urls, options.beforeDownload, targetVersion),
    ),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layer({
          ...config,
          mode: options.mode ?? "web",
          desktopAppVersion: options.desktopAppVersion,
        }),
        ManagedPolicy.layerTest(options.policy),
        ...(options.desktopTelemetryReceiver === undefined
          ? []
          : [DesktopTelemetryReceiver.layerTest(options.desktopTelemetryReceiver)]),
      ),
    ),
  );
  return { selfUpdate, order, urls, baseDir, preflightProtocols, dbPath: config.dbPath };
});

const createDatabaseWithClubLedger = Effect.fn("createDatabaseWithClubLedger")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
  using db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO effect_sql_migrations VALUES (87, 'ProjectionProjectsCustomTitle');
    CREATE TABLE club_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO club_sql_migrations VALUES (1, 'ClubGroups'), (2, 'ClubTaskNumbers');
  `);
});

it.layer(NodeServices.layer)("server self update", (it) => {
  it.effect.each([
    { asset: "checksums", status: 504 },
    { asset: "archive", status: 503 },
    { asset: "checksums", status: 403 },
  ])("reports an HTTP $status downloading $asset and allows retry", ({ asset, status }) =>
    Effect.gen(function* () {
      let failDownload = true;
      const downloadFailed = yield* Deferred.make<void>();
      const { selfUpdate, order, baseDir } = yield* makeHarness({
        httpClient: releaseHttpClient([], []).pipe(
          HttpClient.transform((response, request) => {
            if (!failDownload || request.url.endsWith("/SHA256SUMS") !== (asset === "checksums"))
              return response;
            Deferred.doneUnsafe(downloadFailed, Effect.void);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                HttpClientRequest.get("https://user:password@cdn.example/private?token=secret"),
                new Response("private response body", { status }),
              ),
            );
          }),
        ),
      });
      const failing = yield* selfUpdate
        .update({ targetVersion: "1.1.0" })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(downloadFailed);
      // A 5xx is retried after 2, 4, then 8 seconds before the update gives up.
      yield* TestClock.adjust("14 seconds");
      const error = yield* Fiber.join(failing);
      expect(error.reason).toBe(
        `Could not prepare t3@1.1.0 while downloading the t3 release ${asset} (HTTP ${status} from cdn.example).`,
      );
      expect(order).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
      failDownload = false;
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["extract", "preflight", "accept"]);
    }),
  );

  // regression: #34502 a remote update never replaces the launcher, so it can be older than the server
  it.effect("names its launcher's protocol to the staged preflight, not its own", () =>
    Effect.gen(function* () {
      const { selfUpdate, preflightProtocols, baseDir } = yield* makeHarness({
        launcherProtocol: 3,
      });
      yield* TestClock.setTime(5_000);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(preflightProtocols).toEqual(["3"]);
      // That launcher holds no lock between its servers; SSH launches wait on this marker instead.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(
        JSON.parse(
          yield* fs.readFileString(path.join(baseDir, "runtime", "desktop-update-in-progress")),
        ),
      ).toEqual({ startedAt: 5_000, expiresAt: 65_000 });
    }),
  );

  it.effect.each(
    ["1.1.0", "1.1.0-nightly.20261124.1"].flatMap((targetVersion) =>
      [undefined, 1, 2].map((preflightClubHead) => ({ targetVersion, preflightClubHead })),
    ),
  )(
    "启动服务交接前核对 $targetVersion 的预检 Club 水位 $preflightClubHead",
    ({ targetVersion, preflightClubHead }) =>
      Effect.gen(function* () {
        const { selfUpdate, order, dbPath } = yield* makeHarness({
          targetVersion,
          ...(preflightClubHead === undefined
            ? {}
            : { targetClubDatabaseMigration: preflightClubHead }),
        });
        yield* createDatabaseWithClubLedger(dbPath);

        const update = selfUpdate.update({
          targetVersion,
          targetDatabaseMigration: BUILD_MIGRATION_HEAD,
          targetClubDatabaseMigration: 2,
        });
        if (preflightClubHead === 2) {
          expect((yield* update).updateId).toBe("launcher-id");
          expect(order).toEqual(["download", "extract", "preflight", "accept"]);
        } else {
          expect((yield* update.pipe(Effect.flip)).reason).toContain("Club 迁移账本");
          expect(order).toEqual(["download", "extract", "preflight"]);
        }
      }),
  );

  it.effect("桌面托管更新核验 Club 水位和下载版本", () =>
    Effect.gen(function* () {
      const targets: string[] = [];
      let downloadedVersion = "1.1.1-nightly.20261124.1";
      const { selfUpdate, dbPath } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          commit: () => Effect.die("unexpected desktop app update commit"),
          run: () =>
            Effect.sync(() => {
              targets.push(downloadedVersion);
              return { targetVersion: downloadedVersion, method: "desktop-app" as const };
            }),
        },
      });
      yield* createDatabaseWithClubLedger(dbPath);
      const input = {
        channel: "nightly" as const,
        targetVersion: "1.1.0-nightly.20261124.1",
        targetDatabaseMigration: BUILD_MIGRATION_HEAD,
      };
      expect((yield* selfUpdate.update(input).pipe(Effect.flip)).reason).toContain("Club 迁移账本");
      expect(
        (yield* selfUpdate.update({ ...input, targetClubDatabaseMigration: 1 }).pipe(Effect.flip))
          .reason,
      ).toContain("Club 迁移账本");
      expect(targets).toEqual([]);

      const compatible = { ...input, targetClubDatabaseMigration: 2 };
      expect((yield* selfUpdate.update(compatible).pipe(Effect.flip)).reason).toContain("1.1.1");
      downloadedVersion = input.targetVersion;
      expect((yield* selfUpdate.update(compatible)).targetVersion).toBe(input.targetVersion);
      expect(targets).toEqual(["1.1.1-nightly.20261124.1", input.targetVersion]);
    }),
  );

  it.effect("桌面同轨更新兼容旧客户端，仍拒绝降级与已知不兼容的 Club 水位", () =>
    Effect.gen(function* () {
      const targets: string[] = [];
      const { selfUpdate, dbPath } = yield* makeHarness({
        mode: "desktop",
        desktopAppVersion: "0.2.14",
        desktopAppUpdate: {
          available: true,
          commit: () => Effect.die("unexpected desktop app update commit"),
          run: () =>
            Effect.sync(() => {
              targets.push("1.1.1");
              return { targetVersion: "1.1.1", method: "desktop-app" as const };
            }),
        },
      });
      yield* createDatabaseWithClubLedger(dbPath);

      expect(
        (yield* selfUpdate.update({ targetVersion: "0.2.13" }).pipe(Effect.flip)).reason,
      ).toContain("0.2.14");
      expect(
        (yield* selfUpdate
          .update({ targetVersion: "1.1.0", targetClubDatabaseMigration: 1 })
          .pipe(Effect.flip)).reason,
      ).toContain("Club 迁移账本");
      expect(targets).toEqual([]);

      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).targetVersion).toBe("1.1.1");
      expect(targets).toEqual(["1.1.1"]);
    }),
  );

  it.effect.each([
    { cancelled: true, publishesEvent: true },
    { cancelled: false, publishesEvent: true },
    { cancelled: false, publishesEvent: false },
  ])("stages a busy desktop (cancelled: $cancelled, run event: $publishesEvent)", (scenario) =>
    Effect.gen(function* () {
      const { cancelled, publishesEvent } = scenario;
      const count = yield* Ref.make(1);
      const settled = yield* Deferred.make<void>();
      const committed = yield* Deferred.make<string>();
      const cancellation = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        activity: {
          count: Ref.get(count),
          reserve: Ref.get(count),
          release: Effect.void,
          cursor: Effect.succeed(0),
          changes: () =>
            publishesEvent ? Stream.fromEffect(Deferred.await(settled)) : Stream.never,
        },
        desktopAppUpdate: {
          available: true,
          run: (_report, _track, holdPrepared) => {
            expect(holdPrepared).toBe(true);
            return Effect.succeed({
              targetVersion: "1.1.0",
              method: "desktop-app",
              desktopUpdateToken: "prepared",
            });
          },
          commit: (requestId, _handoff, skipRefresh) => {
            expect(skipRefresh).toBe(true);
            return Deferred.succeed(committed, requestId).pipe(Effect.andThen(Effect.never));
          },
          cancel: (requestId) => Deferred.succeed(cancellation, requestId),
        },
      });
      const result = yield* selfUpdate.update({
        targetVersion: "1.1.0",
        restartPolicy: "when-idle",
      });
      expect(result).toEqual({
        method: "desktop-app",
        targetVersion: "1.1.0",
        deferred: true,
        activeTaskCount: 1,
      });
      const waiting = yield* Stream.runHead(selfUpdate.subscribeStatus);
      expect(waiting).toEqual(
        expect.objectContaining({
          value: expect.objectContaining({
            status: "waiting-for-idle",
            requestId: "prepared",
            activeTaskCount: 1,
          }),
        }),
      );
      expect(yield* Deferred.isDone(committed)).toBe(false);
      expect((yield* selfUpdate.cancel({ requestId: "old" })).cancelled).toBe(false);

      if (cancelled) {
        expect((yield* selfUpdate.cancel({ requestId: "prepared" })).cancelled).toBe(true);
        expect(yield* Deferred.await(cancellation)).toBe("prepared");
        expect(yield* Stream.runHead(selfUpdate.subscribeStatus)).toEqual(
          expect.objectContaining({ value: { status: "idle" } }),
        );
      }
      yield* Ref.set(count, 0);
      yield* Deferred.succeed(settled, undefined);
      if (!publishesEvent) yield* TestClock.adjust("2 seconds");
      if (cancelled) {
        expect(yield* Deferred.isDone(committed)).toBe(false);
      } else {
        expect(yield* Deferred.await(committed)).toBe("prepared");
      }
    }),
  );

  // regression: #5181 make remote updates rollback-safe
  it.effect("rejects invalid versions and desktop-managed servers before staging", () =>
    Effect.gen(function* () {
      const web = yield* makeHarness();
      expect(
        (yield* web.selfUpdate.update({ targetVersion: "latest" }).pipe(Effect.flip)).reason,
      ).toBe("'latest' is not an exact t3 version.");
      const desktop = yield* makeHarness({ mode: "desktop" });
      expect(
        (yield* desktop.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
      ).toContain("desktop app");
      expect([...web.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("refuses every update when the managed policy turns updates off", () =>
    Effect.gen(function* () {
      const policy: ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "off" } },
      };
      const service = yield* makeHarness({ policy });
      const desktop = yield* makeHarness({
        mode: "desktop",
        policy,
        desktopAppUpdate: {
          available: true,
          run: () => Effect.die("unexpected desktop app update run"),
          commit: () => Effect.never,
        },
      });
      for (const harness of [service, desktop]) {
        expect(
          (yield* harness.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("Example Corp manages T3 Code updates.");
      }
      expect([...service.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("lets a user start an update, but only to stable without nightly", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            updates: {
              mode: "auto",
              allowNightly: false,
              feedUrl: "https://updates.example.com/t3code/",
            },
          },
        },
      });
      expect(
        (yield* selfUpdate.update({ targetVersion: "1.2.0-nightly.20261028.1" }).pipe(Effect.flip))
          .reason,
      ).toBe("Example Corp manages T3 Code updates. Only stable releases can be installed.");
      expect(order).toEqual([]);
      // The mirror lists only 1.1.0's archive.
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "Example Corp's update mirror has no t3@1.2.0 for this machine.",
      );
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      // The release comes from the policy's mirror, not GitHub.
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/updates\.example\.com\/t3code\/v1\.[12]\.0\//);
    }),
  );

  it.effect("delegates desktop-managed updates to the desktop app when available", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({ targetVersion: "1.2.0", method: "desktop-app" as const }),
            ),
          commit: () => Effect.never,
        },
      });
      const result = yield* selfUpdate.update({ targetVersion: "1.1.0" }, (stage) =>
        Effect.sync(() => void stages.push(stage)),
      );
      expect(result).toEqual({ targetVersion: "1.2.0", method: "desktop-app" });
      expect(stages).toEqual(["downloading", "installing"]);
      expect(order).toEqual([]);
    }),
  );

  it.effect("allows only one update at a time", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        requestUpdate: () =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(accepted))),
      });
      const first = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(requested);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.1" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.succeed(accepted, "launcher-id");
      expect((yield* Fiber.join(first)).updateId).toBe("launcher-id");
    }),
  );

  it.effect("stages the runtime without asking the launcher to restart", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "preflight", "accept"]);
    }),
  );

  // regression: #28198 a slow staged preflight on a loaded host no longer fails the update
  it.effect("waits for a staged preflight that takes a minute on a loaded host", () =>
    Effect.gen(function* () {
      const preflightStarted = yield* Deferred.make<void>();
      const { selfUpdate, order } = yield* makeHarness({
        preflightDuration: "60 seconds",
        preflightStarted,
      });
      const update = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(preflightStarted);
      yield* TestClock.adjust("60 seconds");
      const exit = yield* Fiber.await(update);
      expect(exit._tag === "Failure" ? String(exit.cause) : "launcher handoff").toBe(
        "launcher handoff",
      );
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  it.effect("keeps preparing after the progress stream closes", () =>
    Effect.gen(function* () {
      const releaseDownload = yield* Deferred.make<void>();
      const sawDownloading = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const { selfUpdate, order } = yield* makeHarness({
        beforeDownload: Deferred.await(releaseDownload),
        requestUpdate: () =>
          Effect.sync(() => {
            order.push("accept");
          }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.as("launcher-id")),
      });

      const consumed = yield* ServerSelfUpdate.updateProgressStream(
        {
          ...selfUpdate,
          update: (...args) =>
            selfUpdate.update(...args).pipe(Effect.ensuring(Deferred.succeed(finished, undefined))),
        },
        { targetVersion: "1.1.0" },
      ).pipe(
        Stream.tap((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(sawDownloading, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      yield* Deferred.await(sawDownloading);
      yield* Fiber.interrupt(consumed);
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );

      yield* Deferred.succeed(releaseDownload, undefined);
      yield* Deferred.await(accepted);
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.await(finished);
    }),
  );
});

it.layer(NodeServices.layer)("pruning runtimes on start", (it) => {
  const staleVersion = "0.0.1";
  const otherProcesses = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        stdout: "p42\nftxt\nn/bin/sh\n",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });

  const pruneOnStart = Effect.fn("test.prune_on_start")(function* (input: {
    readonly executable: "own runtime" | "elsewhere";
    readonly managed?: boolean;
    readonly symlinkedHome?: boolean;
    readonly servicePlistStarts?: string;
    readonly servicePlistThroughLink?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    for (const version of [staleVersion, packageJson.version]) {
      const directory = path.join(realHome, "runtime", "versions", version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t3"), "");
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      yield* fs.utimes(sentinel, 0, 0);
    }
    if (input.symlinkedHome) yield* fs.symlink(realHome, baseDir);
    const userHome = path.join(tempDir, "user");
    if (input.servicePlistStarts !== undefined) {
      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const programHome = input.servicePlistThroughLink
        ? path.join(tempDir, "alias-home")
        : baseDir;
      if (input.servicePlistThroughLink) yield* fs.symlink(realHome, programHome);
      const program = path.join(programHome, "runtime", "versions", input.servicePlistStarts, "t3");
      yield* fs.writeFileString(
        path.join(agentsDir, "com.t3tools.t3code.service.plist"),
        `<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>${program}</string>\n<string>__service-launcher</string>\n</array>\n</dict></plist>\n`,
      );
    }
    // Like `process.execPath`, the running runtime is reported by its real path.
    const executablePath =
      input.executable === "own runtime"
        ? yield* fs.realPath(path.join(versionsDir, packageJson.version, "t3"))
        : "/usr/local/bin/node";
    const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
      baseDir,
      managed: input.managed ?? false,
    }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, userHome),
      Effect.provideService(ProcessRunner.ProcessRunner, otherProcesses),
    );
    return { removed, remaining: (yield* fs.readDirectory(versionsDir)).toSorted() };
  });

  // The SSH launcher runs `t3 serve` straight from the pinned runtime, with no boot service.
  it.effect("prunes for a server started from its home's pinned runtime", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "own runtime" });
      expect(removed).toEqual([staleVersion]);
      expect(remaining).toEqual([packageJson.version]);
    }),
  );

  it.effect("recognizes its runtime through a symlinked T3 home", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "own runtime", symlinkedHome: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
  it.effect.each([
    { name: "", throughLink: false },
    { name: " through a symlinked T3 home", throughLink: true },
  ])("keeps the runtime a stopped service's launch agent starts$name", ({ throughLink }) =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({
        executable: "own runtime",
        servicePlistStarts: staleVersion,
        servicePlistThroughLink: throughLink,
      });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );

  it.effect("leaves runtimes alone for an unmanaged server started elsewhere", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "elsewhere" });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );
});

it("a host crosses tracks only to a release that knows its whole database", () => {
  const cross = (
    serverVersion: string,
    targetVersion: string,
    targetDatabaseMigration: number | undefined,
    databaseMigration = 72,
  ) =>
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion,
      targetVersion,
      targetDatabaseMigration,
      databaseMigration: () => databaseMigration,
    });
  const nightly = "0.1.4-nightly.20261027.3796";

  expect(cross(nightly, "0.1.4", 72)).toBeNull();
  // Another client moved this host to a newer Nightly after the switch was planned.
  expect(cross(nightly, "0.1.4", 72, 73)).toContain("does not support yet");
  expect(cross(nightly, "0.1.4", undefined)).toContain("Cannot confirm");
  // A Stable tag can carry a migration the latest Nightly lacks.
  expect(cross("0.1.4", nightly, 72, 73)).toContain("does not support yet");
  expect(cross("0.1.3", "0.1.4", undefined)).toBeNull();
  // A database that exists but cannot be read proves nothing.
  expect(
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion: nightly,
      targetVersion: "0.1.4",
      targetDatabaseMigration: 72,
      databaseMigration: () => undefined,
    }),
  ).toContain("Cannot confirm");
});

it.layer(NodeServices.layer)("ServerSelfUpdate desktop idle restart lease", (it) => {
  it.effect(
    "grants an atomic idle fence only when no tasks block, rejects concurrent updates while held, and releases on cancel or TTL",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let dispatchLeaseMessage:
            | ((
                message: DesktopIdleRestartLeaseRequest | DesktopIdleRestartLeaseRelease,
              ) => Effect.Effect<void>)
            | undefined;
          const results: Array<{
            readonly leaseId: string;
            readonly granted: boolean;
            readonly activeTaskCount: number;
          }> = [];
          let activeTasks = 2;
          let fenced = false;
          const ttlReleased = yield* Deferred.make<void>();
          let signalNextRelease = false;

          const { selfUpdate } = yield* makeHarness({
            mode: "desktop",
            desktopAppVersion: "1.0.0",
            activity: {
              count: Effect.sync(() => activeTasks),
              reserve: Effect.sync(() => {
                if (activeTasks === 0) fenced = true;
                return activeTasks;
              }),
              release: Effect.gen(function* () {
                fenced = false;
                if (signalNextRelease) {
                  signalNextRelease = false;
                  yield* Deferred.succeed(ttlReleased, undefined);
                }
              }),
              cursor: Effect.succeed(0),
              changes: () => Stream.empty,
            },
            desktopTelemetryReceiver: {
              onIdleRestartLeaseMessage: (handler) =>
                Effect.sync(() => {
                  dispatchLeaseMessage = handler;
                }),
              sendIdleRestartLeaseResult: (result) =>
                Effect.sync(() => {
                  results.push(result);
                }),
            },
          });

          const send = (message: DesktopIdleRestartLeaseRequest | DesktopIdleRestartLeaseRelease) =>
            dispatchLeaseMessage!(message);

          // Active tasks present -> denied without fencing.
          yield* send({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-busy",
          });
          expect(results).toEqual([{ leaseId: "lease-busy", granted: false, activeTaskCount: 2 }]);
          expect(fenced).toBe(false);

          // Server becomes idle -> granted and fenced; concurrent second lease & manual update are refused.
          activeTasks = 0;
          yield* send({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-1",
          });
          expect(results[1]).toEqual({ leaseId: "lease-1", granted: true, activeTaskCount: 0 });
          expect(fenced).toBe(true);

          yield* send({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-overlap",
          });
          expect(results[2]).toEqual({
            leaseId: "lease-overlap",
            granted: false,
            activeTaskCount: 1,
          });
          const blockedError = yield* selfUpdate
            .update({ targetVersion: "1.1.0" })
            .pipe(Effect.flip);
          expect(blockedError.reason).toContain("already in progress");

          // Explicit release clears the fence immediately.
          yield* send({
            version: 1,
            type: "releaseIdleRestartLease",
            leaseId: "lease-1",
          });
          expect(fenced).toBe(false);

          // A leaked lease auto-releases after the 30-second TTL safety timeout.
          signalNextRelease = true;
          yield* send({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-ttl",
          });
          expect(fenced).toBe(true);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(ttlReleased);
          expect(fenced).toBe(false);
        }),
      ),
  );

  it.effect(
    "blocks desktop idle restart lease when a foreground terminal subprocess is running",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-self-update-terminal-test-",
          });
          const baseConfig = yield* ServerConfig.ServerConfig.pipe(
            Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          );
          let dispatchLeaseMessage:
            | ((
                message: DesktopIdleRestartLeaseRequest | DesktopIdleRestartLeaseRelease,
              ) => Effect.Effect<void>)
            | undefined;
          let terminalRunning = true;
          let fenced = false;
          const results: Array<{
            readonly leaseId: string;
            readonly granted: boolean;
            readonly activeTaskCount: number;
          }> = [];

          yield* ServerSelfUpdate.ServerSelfUpdate.pipe(
            Effect.provide(
              ServerSelfUpdate.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ServerConfig.layer({ ...baseConfig, mode: "desktop" }),
                    ManagedPolicy.layerTest(),
                    Layer.succeed(DesktopAppUpdate.DesktopAppUpdate, {
                      available: true,
                      run: () => Effect.die("unexpected run"),
                      commit: () => Effect.die("unexpected commit"),
                      cancel: () => Effect.die("unexpected cancel"),
                    }),
                    Layer.succeed(ServiceLauncherClient.ServiceLauncherClient, {
                      managed: false,
                      protocol: undefined,
                      requestUpdate: () => Effect.die("unexpected"),
                      prepareTrial: () => Effect.undefined,
                    }),
                    Layer.mock(ProjectionStoreV2)({
                      listRestartBlockingRunSessions: Effect.succeed([]),
                    }),
                    Layer.mock(EventSinkV2)({
                      reserveIdleRestart: Effect.sync(() => {
                        fenced = true;
                        return [];
                      }),
                      releaseIdleRestart: Effect.sync(() => {
                        fenced = false;
                      }),
                      latestSequence: () => Effect.succeed(0),
                      stream: () => Stream.empty,
                    }),
                    Layer.mock(ProviderSessionManagerV2)({
                      countRestartBlockingSessions: () => Effect.succeed(0),
                    }),
                    Layer.mock(TerminalManager)({
                      hasRunningSubprocess: Effect.sync(() => terminalRunning),
                    }),
                    DesktopTelemetryReceiver.layerTest({
                      onIdleRestartLeaseMessage: (handler) =>
                        Effect.sync(() => {
                          dispatchLeaseMessage = handler;
                        }),
                      sendIdleRestartLeaseResult: (result) =>
                        Effect.sync(() => {
                          results.push(result);
                        }),
                    }),
                    Layer.succeed(
                      HttpClient.HttpClient,
                      HttpClient.make(() => Effect.die("unexpected http")),
                    ),
                    Layer.succeed(HostProcess.Platform, "darwin"),
                    Layer.succeed(HostProcess.Architecture, "arm64"),
                  ),
                ),
              ),
            ),
          );

          // Foreground terminal command running -> lease denied and EventSink fence released.
          yield* dispatchLeaseMessage!({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-term-busy",
          });
          expect(results[0]).toEqual({
            leaseId: "lease-term-busy",
            granted: false,
            activeTaskCount: 1,
          });
          expect(fenced).toBe(false);

          // Once terminal subprocess finishes -> lease granted and fenced.
          terminalRunning = false;
          yield* dispatchLeaseMessage!({
            version: 1,
            type: "requestIdleRestartLease",
            leaseId: "lease-term-idle",
          });
          expect(results[1]).toEqual({
            leaseId: "lease-term-idle",
            granted: true,
            activeTaskCount: 0,
          });
          expect(fenced).toBe(true);
        }),
      ),
  );
});
