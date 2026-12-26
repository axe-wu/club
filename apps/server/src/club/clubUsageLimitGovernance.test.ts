import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DateTime } from "effect";

import {
  HARD_USAGE_LIMIT_RESET_THRESHOLD_MS,
  isHardUsageLimitFailure,
} from "./clubUsageLimitGovernance.ts";

const NOW_MS = Date.parse("2026-12-11T10:00:00.000Z");

function makeProviderWithWindow(usedPercent: number, resetsAt: string): ServerProvider {
  return {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claude-1"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-11T09:59:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-12-11T09:59:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5h",
          usedPercent,
          resetsAt,
        },
      ],
    },
  };
}

describe("isHardUsageLimitFailure", () => {
  it("classifies hard usage-limit failures vs transient or non-quota errors", () => {
    const shortReset = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 60_000));
    const hardReset = DateTime.formatIso(
      DateTime.makeUnsafe(NOW_MS + HARD_USAGE_LIMIT_RESET_THRESHOLD_MS),
    );
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: Parameters<typeof isHardUsageLimitFailure>[0];
      readonly expected: boolean;
    }> = [
      {
        label: "non-usage_limit failure (overloaded 529)",
        input: {
          failure: {
            class: "provider_error",
            code: "overloaded",
            resetAt: "2026-12-11T15:00:00.000Z",
          },
          nowMs: NOW_MS,
        },
        expected: false,
      },
      {
        label: "transient 429 with short reset window and non-exhausted probe",
        input: {
          failure: { class: "usage_limit", code: "rateLimitExceeded", resetAt: shortReset },
          provider: makeProviderWithWindow(42, "2026-12-11T15:00:00.000Z"),
          nowMs: NOW_MS,
        },
        expected: false,
      },
      {
        label: "transient 429 without resetAt and non-exhausted probe",
        input: {
          failure: { class: "usage_limit", code: "429", resetAt: undefined },
          provider: makeProviderWithWindow(70, "2026-12-11T15:00:00.000Z"),
          nowMs: NOW_MS,
        },
        expected: false,
      },
      {
        label: "resetAt at least 5 minutes in the future",
        input: {
          failure: { class: "usage_limit", code: "429", resetAt: hardReset },
          nowMs: NOW_MS,
        },
        expected: true,
      },
      ...(["QUOTA_EXHAUSTED", "usageLimitExceeded", "blocking_limit"] as const).map((code) => ({
        label: `explicit hard-quota code ${code}`,
        input: {
          failure: { class: "usage_limit" as const, code, resetAt: undefined },
          nowMs: NOW_MS,
        },
        expected: true,
      })),
      {
        label: "exhausted provider usageLimits window (>= 100%)",
        input: {
          failure: { class: "usage_limit", code: "429", resetAt: undefined },
          provider: makeProviderWithWindow(100, "2026-12-11T15:00:00.000Z"),
          nowMs: NOW_MS,
        },
        expected: true,
      },
    ];

    for (const { label, input, expected } of cases) {
      assert.strictEqual(isHardUsageLimitFailure(input), expected, label);
    }
  });
});
