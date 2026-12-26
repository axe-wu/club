import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import {
  ANTIGRAVITY_ACCOUNT_BINDING_FILE,
  makeAntigravityUsageProbe,
} from "./antigravityUsageLimits.ts";

const summary = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          window: "weekly",
          remainingFraction: 0.96,
          resetTime: "2026-10-12T19:41:43Z",
        },
        {
          bucketId: "gemini-5h",
          window: "5h",
          remainingFraction: 0.91,
          resetTime: "2026-10-09T16:06:01Z",
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "3p-weekly",
          window: "weekly",
          remainingFraction: 0,
          resetTime: "2026-10-10T15:28:22Z",
        },
        {
          bucketId: "3p-5h",
          window: "5h",
          remainingFraction: 0.44,
          resetTime: "2026-10-09T16:06:30Z",
        },
      ],
    },
  ],
};

const fixture = Effect.fn("AntigravityUsageTest.fixture")(function* (
  options: {
    summary?: unknown;
    /** Per-host quota summaries; hosts not listed fall back to `summary`. */
    summaryByHost?: Record<string, unknown>;
    models?: unknown;
    summaryStatus?: number;
    /** Per-host summary statuses; hosts not listed fall back to `summaryStatus`. */
    summaryStatusByHost?: Record<string, number>;
    tokenStatus?: number;
    refreshToken?: string;
    userId?: string;
    userEmail?: string;
    userInfoByToken?: Record<string, { id: string; email?: string }>;
    userInfoHandler?: (bearerToken: string) => { id: string; email?: string } | undefined;
    userInfoAt?: number;
    missingToken?: boolean;
    authMethod?: "oauth-personal" | "oauth-business" | "gemini-api-key";
    cliQuotaReport?: string;
    cliRefreshedToken?: string;
    platform?: NodeJS.Platform;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "acp_token.json");
  const writeToken = (refreshToken: string) =>
    fs.writeFileString(
      tokenPath,
      JSON.stringify({
        client_id: "client-id",
        client_secret: "client-secret",
        refresh_token: refreshToken,
        project_id: "project-id",
      }),
    );
  if (!options.missingToken) yield* writeToken(options.refreshToken ?? "refresh-a");
  const requests: Array<{ url: string; body: string }> = [];
  const http = HttpClient.make((request, url, _signal, fiber) =>
    Effect.sync(() => {
      const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
      expect(init?.redirect).toBe("manual");
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({ url: request.url, body });
      if (request.url.endsWith("/token")) {
        expect(new URLSearchParams(body).get("grant_type")).toBe("refresh_token");
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { access_token: "access-token", expires_in: 3600 },
            { status: options.tokenStatus ?? 200 },
          ),
        );
      }
      const authHeader = request.headers.authorization;
      const bearerToken = authHeader?.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : "";
      if (options.userInfoByToken === undefined && options.userInfoHandler === undefined) {
        expect(authHeader).toBe("Bearer access-token");
      }
      if (request.url.endsWith("/userinfo")) {
        const mapped = options.userInfoHandler
          ? options.userInfoHandler(bearerToken)
          : options.userInfoByToken?.[bearerToken];
        return HttpClientResponse.fromWeb(
          request,
          mapped
            ? Response.json(mapped)
            : options.userId && options.userInfoHandler === undefined
              ? Response.json({
                  id: options.userId,
                  email: options.userEmail ?? "someone@example.com",
                })
              : Response.json({}, { status: 403 }),
        );
      }
      expect(JSON.parse(body)).toEqual(options.missingToken ? {} : { project: "project-id" });
      expect(request.headers["user-agent"]).toMatch(/^antigravity\/hub\/2\.24\.0 /);
      return HttpClientResponse.fromWeb(
        request,
        request.url.endsWith(":retrieveUserQuotaSummary")
          ? Response.json(options.summaryByHost?.[url.host] ?? options.summary ?? summary, {
              status: options.summaryStatusByHost?.[url.host] ?? options.summaryStatus ?? 200,
            })
          : Response.json(options.models ?? { models: {} }),
      );
    }).pipe(
      Effect.tap(() =>
        request.url.endsWith("/userinfo") && options.userInfoAt !== undefined
          ? TestClock.setTime(options.userInfoAt)
          : Effect.void,
      ),
    ),
  );
  const cliReads: string[] = [];
  let cliQuotaReport = options.cliQuotaReport;
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: options.authMethod ?? "oauth-personal",
    readCliUsage: (profileToken) =>
      Effect.sync(() => {
        cliReads.push(profileToken);
        return cliQuotaReport === undefined
          ? undefined
          : { text: cliQuotaReport, refreshedToken: options.cliRefreshedToken };
      }),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
  );
  return {
    ...usage,
    profileDirectory,
    requests,
    writeToken,
    tokenPath,
    cliTokenPath: path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
    bindingPath: path.join(profileDirectory, "antigravity-acp", ANTIGRAVITY_ACCOUNT_BINDING_FILE),
    cliReads,
    setCliQuotaReport: (next: string | undefined) => {
      cliQuotaReport = next;
    },
  };
});

describe("Antigravity subscription limits", () => {
  // Oracle: the 10:16 UTC payload and its narrow Workaround rule.
  it.effect("omits rolling resets for untouched summary buckets and keeps used Gemini resets", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          groups: [
            {
              buckets: [
                {
                  bucketId: "3p-5h",
                  window: "5h",
                  remainingFraction: 1,
                  resetTime: "2026-10-21T15:16:05Z",
                },
                {
                  bucketId: "3p-weekly",
                  window: "weekly",
                  remainingFraction: 1,
                  resetTime: "2026-10-28T10:16:05Z",
                },
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0.848104,
                  resetTime: "2026-10-21T13:29:53Z",
                  description:
                    "You have used some of your 5-hour limit, it will fully refresh in 3 hours, 13 minutes.",
                },
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  remainingFraction: 0.9620177,
                  resetTime: "2026-10-28T08:29:53Z",
                  description:
                    "You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.",
                },
              ],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("3p-5h")).toEqual({
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      });
      expect(byId.get("3p-weekly")).toEqual({
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      });
      expect(byId.get("gemini-5h")?.resetsAt).toBe("2026-10-21T13:29:53.000Z");
      expect(byId.get("gemini-weekly")?.resetsAt).toBe("2026-10-28T08:29:53.000Z");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: measure the tolerance from the summary request, after auth.
  it.effect("uses summary request time after authentication for the reset tolerance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:02Z")));
      const { probe } = yield* fixture({
        userInfoAt: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")),
        summary: {
          buckets: [
            {
              bucketId: "3p-5h",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:03Z",
            },
          ],
        },
      });
      expect((yield* probe).windows[0]?.resetsAt).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: keep descriptions, measured resets, and spent buckets.
  it.effect("keeps summary resets with a description, a distant reset, or no quota left", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "described",
              window: "5h",
              remainingFraction: 1,
              description: "Reported reset",
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "distant",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T12:16:04Z",
            },
            {
              bucketId: "spent",
              window: "5h",
              remainingFraction: 0,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "overfull",
              window: "5h",
              remainingFraction: 1.01,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "empty-description",
              window: "5h",
              remainingFraction: 1,
              description: "",
              resetTime: "2026-10-21T15:16:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "described", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "empty-description", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "overfull", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "spent", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "distant", resetsAt: "2026-10-28T12:16:04.000Z" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: the 60-second tolerance applies to both known window lengths.
  it.effect("omits summary resets 59 seconds away but keeps resets 61 seconds away", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "5h-before",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:15:05Z",
            },
            {
              bucketId: "5h-after",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:05Z",
            },
            {
              bucketId: "5h-edge",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:04Z",
            },
            {
              bucketId: "weekly-after",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:17:03Z",
            },
            {
              bucketId: "weekly-before",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:03Z",
            },
            {
              bucketId: "weekly-edge",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "5h-after", resetsAt: "2026-10-21T15:17:05.000Z" },
        { id: "5h-before", resetsAt: undefined },
        { id: "5h-edge", resetsAt: undefined },
        { id: "weekly-after", resetsAt: undefined },
        { id: "weekly-before", resetsAt: "2026-10-28T10:15:03.000Z" },
        { id: "weekly-edge", resetsAt: undefined },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: workspace sign-ins are metered on cloudcode-pa, so its reading wins even when less used.
  it.effect("reports a business account's quota from the endpoint it is metered on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        authMethod: "oauth-business",
        summaryByHost: {
          "daily-cloudcode-pa.googleapis.com": {
            buckets: [
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 1,
                resetTime: "2026-10-21T15:16:04Z",
              },
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 0.5,
                resetTime: "2026-10-27T10:16:04Z",
              },
            ],
          },
          "cloudcode-pa.googleapis.com": {
            buckets: [
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 0.5,
                resetTime: "2026-10-21T13:16:04Z",
              },
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 1,
                resetTime: "2026-10-28T10:16:04Z",
              },
            ],
          },
        },
      });
      expect((yield* probe).windows).toEqual([
        {
          id: "3p-5h",
          label: "Claude & GPT (shared) · 5-hour",
          kind: "session",
          usedPercent: 50,
          windowDurationMins: 300,
          resetsAt: "2026-10-21T13:16:04.000Z",
        },
        {
          id: "3p-weekly",
          label: "Claude & GPT (shared) · Weekly",
          kind: "weekly",
          usedPercent: 0,
          windowDurationMins: 10080,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: model quotas have no evidence for the summary-only rule.
  it.effect("keeps full model fallback resets even at a full window from the request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summaryStatus: 404,
        models: {
          models: {
            "gemini-a": {
              quotaInfo: { remainingFraction: 1, resetTime: "2026-10-21T15:16:04Z" },
              weeklyQuotaInfo: { remainingFraction: 1, resetTime: "2026-10-28T10:16:04Z" },
            },
          },
        },
      });
      expect(
        (yield* probe).windows.map(({ id, resetsAt, windowDurationMins }) => ({
          id,
          resetsAt,
          windowDurationMins,
        })),
      ).toEqual([
        { id: "gemini-weekly", resetsAt: "2026-10-28T10:16:04.000Z", windowDurationMins: 10080 },
        { id: "gemini-quota", resetsAt: "2026-10-21T15:16:04.000Z", windowDurationMins: undefined },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports separate Gemini and shared Claude/GPT five-hour and weekly limits", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture();
      const limits = yield* probe;
      expect(limits.windows).toHaveLength(4);
      expect(limits.unavailable).toBeUndefined();
      expect(limits.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.usedPercent).toBeCloseTo(4);
      expect(byId.get("gemini-5h")?.usedPercent).toBeCloseTo(9);
      expect(byId.get("3p-weekly")).toMatchObject({
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
        resetsAt: "2026-10-10T15:28:22.000Z",
      });
      expect(byId.get("3p-5h")).toMatchObject({ kind: "session", windowDurationMins: 300 });
      expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(56);
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(1);
      expect(
        requests.filter((request) => request.url.endsWith(":retrieveUserQuotaSummary")),
      ).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("merges quota groups that only one endpoint reports", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryByHost: {
          // The daily endpoint can omit Gemini while the other endpoint returns all groups.
          "daily-cloudcode-pa.googleapis.com": {
            groups: [
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.5 },
                  { bucketId: "3p-5h", window: "5h", remainingFraction: 0.3 },
                ],
              },
            ],
          },
        },
      });
      const limits = yield* probe;
      expect(limits.windows.map((window) => window.id).toSorted()).toEqual([
        "3p-5h",
        "3p-weekly",
        "gemini-5h",
        "gemini-weekly",
      ]);
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.label).toBe("Gemini · Weekly");
      expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(70);
      expect(byId.get("3p-weekly")?.usedPercent).toBe(50);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: reported payloads for a personal sign-in, whose runtime meters on the daily endpoint.
  it.effect("reports a personal account's quota from the daily endpoint it is metered on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-07T12:00:00Z")));
      const argon = (remainingFraction: number, resetTime: string) => ({
        groups: [
          {
            displayName: "Gemini 4 Argon",
            buckets: [
              {
                bucketId: "gemini-argon-wtu-weekly",
                window: "weekly",
                remainingFraction,
                resetTime,
              },
            ],
          },
        ],
      });
      const { probe } = yield* fixture({
        authMethod: "oauth-personal",
        summaryByHost: {
          "daily-cloudcode-pa.googleapis.com": argon(0.8623059, "2026-11-14T08:41:35Z"),
          "cloudcode-pa.googleapis.com": argon(0, "2026-11-08T18:27:14Z"),
        },
      });
      expect((yield* probe).windows).toEqual([
        expect.objectContaining({
          id: "gemini-argon-wtu-weekly",
          usedPercent: expect.closeTo(13.77, 2),
          resetsAt: "2026-11-14T08:41:35.000Z",
        }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("labels Argon and Carbon quotas apart from the default Gemini quota", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          groups: [
            ...summary.groups,
            {
              displayName: "Gemini 4 Argon",
              buckets: [
                { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.6 },
              ],
            },
            {
              displayName: "Gemini 4 Carbon",
              buckets: [
                { bucketId: "gemini-carbon-wtu-weekly", window: "weekly", remainingFraction: 0.4 },
              ],
            },
            {
              displayName: " ",
              buckets: [{ bucketId: "gemini-carbon-5h", window: "5h", remainingFraction: 0.8 }],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.label).toBe("Gemini · Weekly");
      expect(byId.get("gemini-argon-wtu-weekly")?.label).toBe("Gemini 4 Argon · Weekly");
      expect(byId.get("gemini-carbon-wtu-weekly")?.label).toBe("Gemini 4 Carbon · Weekly");
      expect(byId.get("gemini-carbon-5h")?.label).toBe("Gemini Carbon · 5-hour");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps one endpoint's quotas when the other fails", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryStatusByHost: { "daily-cloudcode-pa.googleapis.com": 503 },
      });
      const limits = yield* probe;
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("re-reads changed credentials and clears cached access after sign-out", () =>
    Effect.gen(function* () {
      const { probe, clear, requests, writeToken, tokenPath } = yield* fixture();
      const first = yield* probe;
      yield* writeToken("refresh-b");
      const second = yield* probe;
      expect(second.credentialFingerprint).not.toBe(first.credentialFingerprint);
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(2);
      yield* (yield* FileSystem.FileSystem).remove(tokenPath);
      expect((yield* probe).unavailable?.reason).toBe("unsupported");
      yield* writeToken("refresh-b");
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(3);
      yield* clear;
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("names one Google account the same way from every sign-in", () =>
    Effect.gen(function* () {
      const read = (refreshToken: string, userId: string) =>
        fixture({ refreshToken, userId }).pipe(Effect.flatMap((usage) => usage.probe));
      const machineA = yield* read("refresh-a", "google-user-1");
      const machineB = yield* read("refresh-b", "google-user-1");
      const otherAccount = yield* read("refresh-c", "google-user-2");
      expect(machineA.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(machineB.credentialFingerprint).toBe(machineA.credentialFingerprint);
      expect(otherAccount.credentialFingerprint).not.toBe(machineA.credentialFingerprint);
      expect(JSON.stringify(machineA)).not.toMatch(/google-user-1|someone@example.com/);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("falls back to model quotas without inventing a window duration", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryStatus: 404,
        models: {
          models: {
            "gemini-a": {
              modelProvider: "MODEL_PROVIDER_GOOGLE",
              quotaInfo: { remainingFraction: 0.8, resetTime: "2026-10-10T12:00:00Z" },
            },
            "gemini-b": {
              modelProvider: "MODEL_PROVIDER_GOOGLE",
              quotaInfo: { remainingFraction: 0.6, resetTime: "2026-10-10T12:00:00Z" },
            },
            "claude-a": { quotaInfo: { remainingFraction: 0.2 } },
          },
        },
      });
      const limits = yield* probe;
      expect(limits.windows).toHaveLength(2);
      expect(limits.windows.find((window) => window.id === "gemini-quota")?.usedPercent).toBe(40);
      expect(
        limits.windows.every(
          (window) => window.kind === "other" && window.windowDurationMins === undefined,
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips disabled and missing fractions and clamps valid percentages", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            { bucketId: "disabled", remainingFraction: 0, disabled: true },
            { bucketId: "missing", resetTime: "2026-10-10T12:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 2, resetTime: "invalid" },
          ],
        },
      });
      expect((yield* probe).windows).toEqual([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 0,
          windowDurationMins: 300,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("returns a safe failure when OAuth refresh fails", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({ tokenStatus: 401 });
      const limits = yield* probe;
      expect(limits.windows).toEqual([]);
      expect(limits.unavailable?.reason).toBe("probeFailed");
      expect(JSON.stringify(limits)).not.toMatch(/client-secret|refresh-a|access-token/);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reads the native CLI's stored sign-in when acp_token.json is absent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { probe, tokenPath } = yield* fixture({ missingToken: true });
      // The 1.5.x CLI never writes acp_token.json; without a keyring it stores this file instead.
      yield* fs.writeFileString(
        path.join(path.dirname(tokenPath), "antigravity-oauth-token"),
        JSON.stringify({
          token: {
            access_token: "access-token",
            token_type: "Bearer",
            refresh_token: "refresh-a",
            expiry: "2099-01-01T00:00:00Z",
            expires_in: 3600,
          },
          auth_method: "consumer",
          id_token_email: "someone@example.com",
        }),
      );
      const limits = yield* probe;
      expect(limits.unavailable?.message).not.toBe(
        "Sign in with Google to see Antigravity limits.",
      );
      expect(limits.unavailable?.reason).not.toBe("unsupported");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "requires isolated profile token files without falling back to any shared OS keyring",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const cliQuotaReport = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75 },
                    {
                      id: "gemini-5h",
                      window: "5h",
                      remaining_fraction: 1,
                      reset_time: "1970-01-01T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });
        for (const platform of ["darwin", "linux", "win32"] as const) {
          for (const authMethod of ["oauth-personal", "oauth-business"] as const) {
            const renewedToken = JSON.stringify({
              token: { access_token: "access-token", expiry: "2099-01-01T00:00:00Z" },
              id_token_email: "someone@example.com",
            });
            const usage = yield* fixture({
              platform,
              authMethod,
              missingToken: true,
              userId: "google-user-1",
              cliQuotaReport,
              cliRefreshedToken: renewedToken,
            });
            // Missing profile file reports credentialMissing and never invokes CLI fallback.
            const missing = yield* usage.probeStatus;
            expect(missing.authenticated).toBe(false);
            expect(missing.credentialMissing).toBe(true);
            expect(missing.limits.unavailable?.reason).toBe("unsupported");
            expect(usage.cliReads).toEqual([]);
            expect(usage.requests).toEqual([]);

            // Writing the instance's own antigravity-oauth-token restores quota and email.
            yield* fs.writeFileString(usage.cliTokenPath, renewedToken);
            const signedIn = yield* usage.probeStatus;
            expect(signedIn.authenticated).toBe(true);
            expect(signedIn.credentialMissing).toBeUndefined();
            expect(signedIn.email).toBe("someone@example.com");
            expect(signedIn.limits.windows).toHaveLength(4);
            expect(usage.cliReads).toEqual([]);

            // Expired personal profile tokens renew via isolated `agy usage --json`.
            const expired = JSON.stringify({
              token: { access_token: "expired-token", expiry: "1969-01-01T00:00:00Z" },
            });
            yield* fs.writeFileString(usage.cliTokenPath, expired);
            const renewed = yield* usage.probeStatus;
            if (authMethod === "oauth-personal") {
              expect(usage.cliReads).toHaveLength(1);
              expect(renewed.authenticated).toBe(true);
              expect(renewed.limits.windows).toHaveLength(2);
              expect(renewed.limits.credentialFingerprint).toEqual(
                signedIn.limits.credentialFingerprint,
              );
            } else {
              expect(usage.cliReads).toEqual([]);
              expect(renewed.limits.unavailable?.reason).toBe("probeFailed");
            }
            expect(yield* fs.readFileString(usage.cliTokenPath)).toBe(expired);
          }
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "binds, verifies, rejects cross-account mismatches, rebinds on account switch, and clears on logout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const usage = yield* fixture({
          missingToken: true,
          userInfoByToken: {
            "token-alice": { id: "google-alice", email: "alice@example.com" },
            "token-bob": { id: "google-bob", email: "bob@example.com" },
          },
        });
        const writeCliToken = (accessToken: string, idTokenEmail?: string) =>
          fs.writeFileString(
            usage.cliTokenPath,
            JSON.stringify({
              token: { access_token: accessToken, expiry: "2099-01-01T00:00:00Z" },
              ...(idTokenEmail ? { id_token_email: idTokenEmail } : {}),
            }),
            { mode: 0o600 },
          );

        // Missing profile credential fails both pre-flight and bindAccount.
        expect((yield* usage.assertProfileCredentialReady.pipe(Effect.flip)).reason).toBe(
          "missing",
        );
        expect((yield* usage.bindAccount.pipe(Effect.flip)).reason).toBe("missing");

        // Bind Alice's account and persist `.t3-account-binding.json`.
        yield* writeCliToken("token-alice", "alice@example.com");
        const boundAlice = yield* usage.bindAccount;
        expect(boundAlice?.email).toBe("alice@example.com");
        expect(yield* fs.exists(usage.bindingPath)).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(usage.bindingPath)).mode & 0o777).toBe(0o600);
        }

        // Verification succeeds and caches by token digest until the file changes.
        const userinfoBefore = usage.requests.filter((r) => r.url.endsWith("/userinfo")).length;
        expect((yield* usage.verifyBoundAccount())?.email).toBe("alice@example.com");
        expect(usage.requests.filter((r) => r.url.endsWith("/userinfo")).length).toBe(
          userinfoBefore,
        );
        expect((yield* usage.probeStatus).email).toBe("alice@example.com");

        // Swapping the token file to Bob's account is rejected at both session and quota boundaries.
        yield* writeCliToken("token-bob", "bob@example.com");
        const preflightMismatch = yield* usage.assertProfileCredentialReady.pipe(Effect.flip);
        expect(preflightMismatch.reason).toBe("mismatch");
        expect(preflightMismatch.detail).toContain("alice@example.com");
        expect(preflightMismatch.detail).toContain("bob@example.com");

        const sessionMismatch = yield* usage.verifyBoundAccount().pipe(Effect.flip);
        expect(sessionMismatch.reason).toBe("mismatch");
        expect(sessionMismatch.detail).toContain("alice@example.com");
        expect(sessionMismatch.detail).toContain("bob@example.com");

        const quotaMismatch = yield* usage.probeStatus;
        expect(quotaMismatch.authenticated).toBe(false);
        expect(quotaMismatch.accountMismatch).toBe(true);
        expect(quotaMismatch.limits.unavailable?.reason).toBe("probeFailed");
        expect(quotaMismatch.limits.unavailable?.message).toContain("alice@example.com");

        // Explicit re-login (`bindAccount`) switches the binding cleanly to Bob.
        const boundBob = yield* usage.bindAccount;
        expect(boundBob?.email).toBe("bob@example.com");
        expect((yield* usage.verifyBoundAccount())?.email).toBe("bob@example.com");
        const bobQuota = yield* usage.probeStatus;
        expect(bobQuota.authenticated).toBe(true);
        expect(bobQuota.email).toBe("bob@example.com");

        // Logout clears the persisted binding file.
        yield* usage.clearBinding;
        expect(yield* fs.exists(usage.bindingPath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "prefers antigravity-oauth-token over stale acp_token.json, cleans legacy token on bind, and removes all credentials on clearCredentials",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const usage = yield* fixture({
          userInfoByToken: {
            "access-token": { id: "google-alice", email: "alice@example.com" },
            "token-bob": { id: "google-bob", email: "bob@example.com" },
          },
        });
        // Both legacy `acp_token.json` (Alice) and modern `antigravity-oauth-token` (Bob) exist.
        expect(yield* fs.exists(usage.tokenPath)).toBe(true);
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-bob", expiry: "2099-01-01T00:00:00Z" },
            id_token_email: "bob@example.com",
          }),
          { mode: 0o600 },
        );

        // `bindAccount` binds Bob from `antigravity-oauth-token` and deletes stale `acp_token.json`.
        const bound = yield* usage.bindAccount;
        expect(bound?.email).toBe("bob@example.com");
        expect(yield* fs.exists(usage.tokenPath)).toBe(false);
        expect(yield* fs.exists(usage.cliTokenPath)).toBe(true);

        // `clearCredentials` removes binding, legacy `acp_token.json`, and `antigravity-oauth-token`.
        yield* usage.writeToken("refresh-leftover");
        expect(yield* fs.exists(usage.tokenPath)).toBe(true);
        yield* usage.clearCredentials;
        expect(yield* fs.exists(usage.bindingPath)).toBe(false);
        expect(yield* fs.exists(usage.tokenPath)).toBe(false);
        expect(yield* fs.exists(usage.cliTokenPath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "fails closed on a corrupted .t3-account-binding.json and never silently rebinds another account",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const usage = yield* fixture({
          missingToken: true,
          userInfoByToken: {
            "token-bob": { id: "google-bob", email: "bob@example.com" },
          },
        });
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-bob", expiry: "2099-01-01T00:00:00Z" },
            id_token_email: "bob@example.com",
          }),
          { mode: 0o600 },
        );
        yield* fs.writeFileString(usage.bindingPath, "{truncated-json", { mode: 0o600 });

        expect((yield* usage.assertProfileCredentialReady.pipe(Effect.flip)).reason).toBe(
          "unverified",
        );
        expect(
          (yield* usage.verifyBoundAccount({ bindIfUnbound: true }).pipe(Effect.flip)).reason,
        ).toBe("unverified");
        const probed = yield* usage.probeStatus;
        expect(probed.authenticated).toBe(false);
        expect(probed.accountMismatch).toBe(true);
        // Corrupted binding file stays untouched until explicit sign-in (`bindAccount`).
        expect(yield* fs.readFileString(usage.bindingPath)).toBe("{truncated-json");

        // Explicit `bindAccount` atomically replaces the corrupted binding file.
        const rebound = yield* usage.bindAccount;
        expect(rebound?.email).toBe("bob@example.com");
        expect(JSON.parse(yield* fs.readFileString(usage.bindingPath))).toMatchObject({
          email: "bob@example.com",
          authMethod: "oauth-personal",
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "degrades safely via id_token_email when /userinfo is unreachable and upgrades binding once reachable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        let userInfoAvailable = false;
        const usage = yield* fixture({
          missingToken: true,
          userInfoHandler: (token) =>
            !userInfoAvailable
              ? undefined
              : token === "token-alice"
                ? { id: "google-alice", email: "alice@example.com" }
                : undefined,
        });
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-alice", expiry: "2099-01-01T00:00:00Z" },
            id_token_email: "alice@example.com",
          }),
          { mode: 0o600 },
        );

        // Proxy/offline sign-in still binds Alice via `id_token_email` without a `fingerprint`.
        const boundOffline = yield* usage.bindAccount;
        expect(boundOffline?.email).toBe("alice@example.com");
        const savedOffline = JSON.parse(yield* fs.readFileString(usage.bindingPath)) as {
          fingerprint?: string;
          email?: string;
        };
        expect(savedOffline.email).toBe("alice@example.com");
        expect(savedOffline.fingerprint).toBeUndefined();

        // Matching `id_token_email` passes offline verification; mismatched `id_token_email` fails closed.
        expect((yield* usage.verifyBoundAccount())?.email).toBe("alice@example.com");
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-bob", expiry: "2099-01-01T00:00:00Z" },
            id_token_email: "bob@example.com",
          }),
          { mode: 0o600 },
        );
        expect((yield* usage.verifyBoundAccount().pipe(Effect.flip)).reason).toBe("mismatch");

        // Missing `id_token_email` while `/userinfo` is unreachable fails closed as `unverified`.
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-alice", expiry: "2099-01-01T00:00:00Z" },
          }),
          { mode: 0o600 },
        );
        expect((yield* usage.verifyBoundAccount().pipe(Effect.flip)).reason).toBe("unverified");

        // Once `/userinfo` becomes reachable, `verifyBoundAccount` upgrades the binding with `fingerprint`.
        yield* fs.writeFileString(
          usage.cliTokenPath,
          JSON.stringify({
            token: { access_token: "token-alice", expiry: "2099-01-01T00:00:00Z" },
            id_token_email: "alice@example.com",
          }),
          { mode: 0o600 },
        );
        userInfoAvailable = true;
        const upgraded = yield* usage.verifyBoundAccount();
        expect(upgraded?.email).toBe("alice@example.com");
        const savedUpgraded = JSON.parse(yield* fs.readFileString(usage.bindingPath)) as {
          fingerprint?: string;
          email?: string;
        };
        expect(savedUpgraded.fingerprint).toBe(upgraded?.fingerprint);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "retries transient /userinfo failures on legacy acp_token.json instead of caching unverified state",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        let userInfoAvailable = true;
        const usage = yield* fixture({
          userInfoHandler: () =>
            userInfoAvailable ? { id: "google-alice", email: "alice@example.com" } : undefined,
        });
        yield* usage.bindAccount;
        yield* usage.clear;

        // First probe sees a transient `/userinfo` failure while `/token` succeeds.
        userInfoAvailable = false;
        const failed = yield* usage.probeStatus;
        expect(failed.authenticated).toBe(false);
        expect(failed.limits.unavailable?.reason).toBe("probeFailed");

        // Next probe immediately retries `/userinfo` and succeeds without waiting 1 hour.
        userInfoAvailable = true;
        const recovered = yield* usage.probeStatus;
        expect(recovered.authenticated).toBe(true);
        expect(recovered.email).toBe("alice@example.com");
        expect(recovered.limits.windows).toHaveLength(4);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("does not make network requests for API keys or missing sign-ins", () =>
    Effect.gen(function* () {
      for (const options of [{ authMethod: "gemini-api-key" as const }, { missingToken: true }]) {
        const { probe, requests } = yield* fixture(options);
        expect((yield* probe).unavailable?.reason).toBe("unsupported");
        expect(requests).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "returns the Google account email alongside quota limits when userinfo includes it",
    () =>
      Effect.gen(function* () {
        const { probeStatus } = yield* fixture({ userId: "google-user-1" });
        const result = yield* probeStatus;
        expect(result.authenticated).toBe(true);
        expect(result.email).toBe("someone@example.com");
        expect(result.limits.windows).toHaveLength(4);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("treats credential filesystem errors as unreadable rather than missing", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* realFs.makeTempDirectoryScoped();
      const failingFs = {
        ...realFs,
        exists: () =>
          Effect.fail({ _tag: "SystemError", reason: "Unknown", message: "EIO" } as never),
      } as FileSystem.FileSystem;
      const usage = yield* makeAntigravityUsageProbe({
        profileDirectory,
        authMethod: "oauth-personal",
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected http call")),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      const readyError = yield* usage.assertProfileCredentialReady.pipe(Effect.flip);
      expect(readyError.reason).toBe("unverified");
      const verifyError = yield* usage.verifyBoundAccount().pipe(Effect.flip);
      expect(verifyError.reason).toBe("unverified");
      const probed = yield* usage.probeStatus;
      expect(probed.credentialMissing).not.toBe(true);
      expect(probed.limits.unavailable?.reason).toBe("probeFailed");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
