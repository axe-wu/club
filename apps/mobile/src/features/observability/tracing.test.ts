import * as NodeModule from "node:module";

import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, describe, vi } from "vite-plus/test";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";

import * as Tracing from "./tracing";

const crashReporting = vi.hoisted(() => ({
  nativeConstants: { manifest: "" },
  loadObserve: vi.fn(),
  loadPreferences: vi.fn(async () => ({ crashReportsEnabled: false })),
  observe: { configure: vi.fn(), dispatchEvents: vi.fn(), reportError: vi.fn() },
}));

const require = NodeModule.createRequire(import.meta.url);
const observeModulePath = require.resolve("expo-observe");
const relayUrl = "https://relay.example.test";
const endpointUrl = `${relayUrl}/v1/mobile/observe`;

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => crashReporting.nativeConstants,
}));
vi.mock("expo-observe", () => crashReporting.loadObserve());
vi.mock("../../persistence/imperative", () => ({
  loadPreferences: crashReporting.loadPreferences,
}));

describe("crash reporting startup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("__DEV__", false);
    const observeModule = new NodeModule.Module(observeModulePath);
    observeModule.exports = {
      get Observe() {
        return crashReporting.loadObserve().Observe;
      },
    };
    observeModule.loaded = true;
    require.cache[observeModulePath] = observeModule;
  });

  afterEach(() => {
    delete require.cache[observeModulePath];
    vi.unstubAllGlobals();
  });

  it("does not initialize Observe in a release without an embedded EAS project ID", async () => {
    crashReporting.nativeConstants.manifest = JSON.stringify({
      extra: { relay: { url: relayUrl }, eas: { observe: { endpointUrl } } },
    });
    crashReporting.loadObserve.mockImplementation(() => {
      throw new Error("Project ID is required to send observability metrics");
    });

    const { crashReportingAvailable, setCrashReportsEnabled } = await import("./observe");

    expect(crashReportingAvailable).toBe(false);
    await setCrashReportsEnabled(true);
    expect(crashReporting.loadObserve).not.toHaveBeenCalled();
    expect(crashReporting.loadPreferences).not.toHaveBeenCalled();
  });

  it("honors the saved preference and can re-enable a configured release", async () => {
    crashReporting.nativeConstants.manifest = JSON.stringify({
      extra: {
        appVariant: "production",
        relay: { url: relayUrl },
        eas: {
          projectId: "e2abc031-ec32-433b-90b9-344c5eb7a92c",
          observe: { endpointUrl },
        },
      },
    });
    crashReporting.loadObserve.mockReturnValue({ Observe: crashReporting.observe });

    const { crashReportingAvailable, reportError, setCrashReportsEnabled } =
      await import("./observe");
    await vi.dynamicImportSettled();

    expect(crashReportingAvailable).toBe(true);
    expect(crashReporting.observe.configure).toHaveBeenLastCalledWith({
      dispatchingEnabled: false,
      environment: "production",
    });
    expect(crashReporting.observe.dispatchEvents).not.toHaveBeenCalled();

    await setCrashReportsEnabled(true);
    expect(crashReporting.observe.dispatchEvents).toHaveBeenCalledOnce();
    expect(crashReporting.observe.configure).toHaveBeenLastCalledWith({
      dispatchingEnabled: true,
      environment: "production",
    });
    const error = new Error("render failed");
    reportError(error);
    expect(crashReporting.observe.reportError).toHaveBeenCalledWith(error);

    await setCrashReportsEnabled(false);
    expect(crashReporting.observe.configure).toHaveBeenLastCalledWith({
      dispatchingEnabled: false,
      environment: "production",
    });
  });
});

it.effect("does not let OTLP serialization failures alter application effects", () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  const layerTracing = Tracing.layerFromConfig(
    {
      tracesUrl: "https://api.axiom.test/v1/traces",
      tracesDataset: "mobile-traces",
      tracesToken: "public-ingest-token",
    },
    {
      appVariant: "test",
      serviceInstanceId: "test-instance",
      serviceVersion: "1.2.3",
    },
  ).pipe(Layer.provide(layerRemoteHttpClient(fetchFn)));
  const failure = { durationNanos: 1n };
  const layerTracedApplication = Layer.effectDiscard(
    Effect.fail(failure).pipe(
      Effect.withSpan("mobile.test.failed-span"),
      withRelayClientTracing,
      Effect.exit,
      Effect.flatMap((exit) => {
        const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined;
        return reason && Cause.isFailReason(reason)
          ? Effect.sync(() => {
              expect(reason.error).toBe(failure);
            })
          : Effect.die(new Error("Expected the original typed failure."));
      }),
    ),
  ).pipe(Layer.provide(layerTracing));

  return Layer.build(layerTracedApplication).pipe(
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(fetchFn).toHaveBeenCalledOnce();
        expect(new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array)).toContain(
          "mobile.test.failed-span",
        );
      }),
    ),
  );
});
