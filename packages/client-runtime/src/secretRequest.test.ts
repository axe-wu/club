import { displaySecretAttachments } from "@t3tools/shared/clubMessagePreview";
import {
  SecretProviderId,
  SecretProviderKind,
  SecretRequestError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";

import {
  derivePendingSecretRequests,
  preparePastedSecretMessage,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestSources,
} from "./secretRequest.ts";

describe("secretRequestDisplay", () => {
  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original thread",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({})).toBe("Stored securely, never shown to the agent");
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
  });
});

describe("secretRequestLink", () => {
  it.each([
    [
      "Open this link and sign in: https://a.dev/x?s=1. Then paste the code.",
      "https://a.dev/x?s=1",
    ],
    ["Open [https://a.dev/x?s=1](https://a.dev/x?s=1) and sign in.", "https://a.dev/x?s=1"],
    ["Sign in [here](https://a.dev/login?state=abc(def)).", "https://a.dev/login?state=abc(def)"],
    ["Sign in at https://a.dev/login?state=abc(def).", "https://a.dev/login?state=abc(def)"],
    ["(Sign in at https://a.dev/login.)", "https://a.dev/login"],
    ["Open **https://a.dev/x?s=1** and sign in.", "https://a.dev/x?s=1"],
    ["Open https://a.dev/x?state=u7o_ and sign in.", "https://a.dev/x?state=u7o_"],
    ["**Sign in at https://a.dev/device**", "https://a.dev/device"],
    ["_Open https://a.dev/device_.", "https://a.dev/device"],
    ["_https://a.dev/x?state=u7o_&client_id=cli_", "https://a.dev/x?state=u7o_&client_id=cli"],
    ["Use client_id acme at https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["_Sign in_ at https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["_Required_: Open https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["(**https://a.dev/login**)", "https://a.dev/login"],
    ["Open ***https://a.dev/device***", "https://a.dev/device"],
    ["Open **_https://a.dev/device_**", "https://a.dev/device"],
    [
      "Open [https://a.dev/x?s=u7o_](https://a.dev/x?s=u7o_) and sign in.",
      "https://a.dev/x?s=u7o_",
    ],
    ["Open `https://a.dev/x?s=1.` and sign in.", "https://a.dev/x?s=1."],
    ["Open https://a.dev/x?s=1, then if needed https://a.dev/x?s=1 again.", "https://a.dev/x?s=1"],
    ["Open https://a.dev or https://b.dev.", undefined],
    ["Open https://a.dev (also written https://a.dev/).", "https://a.dev/"],
    ["Paste the code the CLI printed.", undefined],
  ])("finds the one link in a reason: %s", (reason, href) => {
    expect(secretRequestLink({ reason })?.href).toBe(href);
  });

  it("prefers the agent's url over a link in the reason", () => {
    expect(
      secretRequestLink({ url: "https://auth.acme.dev/a", reason: "See https://docs.acme.dev" })
        ?.host,
    ).toBe("auth.acme.dev");
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

describe("secretRequestSources", () => {
  const onePassword = SecretProviderId.make("1password");
  const providers = {
    [onePassword]: {
      kind: SecretProviderKind.make("one_password"),
      label: "1Password",
      config: { account: "my" },
    },
    [SecretProviderId.make("later")]: {
      kind: SecretProviderKind.make("from_a_newer_build"),
      label: "Later",
      config: {},
    },
  };

  it("offers configured providers only when the server accepts reference answers", () => {
    expect(secretRequestSources({ secretRequestReferences: true }, providers)).toMatchObject([
      { id: onePassword, label: "1Password" },
    ]);
    expect(secretRequestSources({}, providers)).toEqual([]);
    expect(secretRequestSources({ secretRequestReferences: true }, {})).toEqual([]);
  });

  it("answers with a reference only in the provider's syntax", () => {
    const [source] = secretRequestSources({ secretRequestReferences: true }, providers);
    if (source === undefined) throw new Error("expected a source");
    const item = { id: TurnItemId.make("item-1"), threadId: ThreadId.make("thread-1") };
    expect(
      secretRequestAnswerInput(item, {
        type: "reference",
        source,
        reference: " op://vault/item/field ",
      })?.answer,
    ).toEqual({
      type: "reference",
      reference: { provider: onePassword, reference: "op://vault/item/field" },
    });
    expect(
      secretRequestAnswerInput(item, { type: "reference", source, reference: "vault/item" }),
    ).toBeNull();
  });
});

describe("derivePendingSecretRequests", () => {
  it("只返回本地活跃 run 中 pending 状态的凭据请求，过滤已结束 run、非 pending 与继承项", () => {
    const baseItem = {
      type: "secret_request" as const,
      threadId: ThreadId.make("club-participant:t1:a2"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: "API Key",
      startedAt: null,
      completedAt: null,
      updatedAt: null as never,
      label: "API Key",
      reason: "需要访问测试环境",
      secretStatus: "pending" as const,
    };
    const rows = derivePendingSecretRequests({
      runs: [
        { id: "run-active" as never, status: "running" },
        { id: "run-done" as never, status: "completed" },
      ],
      visibleTurnItems: [
        {
          visibility: "local",
          item: { ...baseItem, id: TurnItemId.make("s-active"), runId: "run-active" as never },
        },
        {
          visibility: "local",
          item: { ...baseItem, id: TurnItemId.make("s-stale"), runId: "run-done" as never },
        },
        {
          visibility: "local",
          item: {
            ...baseItem,
            id: TurnItemId.make("s-cancelled"),
            runId: "run-active" as never,
            secretStatus: "cancelled",
          },
        },
        {
          visibility: "inherited",
          item: { ...baseItem, id: TurnItemId.make("s-inherited"), runId: "run-active" as never },
        },
      ],
    });
    expect(rows.map((row) => row.item.id)).toEqual([TurnItemId.make("s-active")]);
  });
});

describe("preparePastedSecretMessage", () => {
  const threadId = ThreadId.make("synthetic-dm");
  const key = { name: "API_KEY", requestId: "secret-1", value: Redacted.make("synthetic-value") };

  it("builds a sendable secret-only message without the value", async () => {
    const result = await preparePastedSecretMessage(
      "",
      threadId,
      [key],
      async (input) => {
        expect(input).toEqual({ threadId, requestId: key.requestId, value: key.value });
        return { file: "/local/secrets/files/0123456789abcdef0123456789abcdef" };
      },
      () => true,
    );
    expect(result).toEqual({
      text: "API_KEY (saved in `/local/secrets/files/0123456789abcdef0123456789abcdef`; read it inside commands and never print it)",
    });
    if ("text" in result) {
      const shown = displaySecretAttachments(result.text);
      expect(shown).toContain("API_KEY");
      expect(shown).not.toContain("/local/secrets");
    }
  });

  it("discards partial work when the user changes conversations", async () => {
    let current = true;
    let stored = 0;
    const result = await preparePastedSecretMessage(
      "draft",
      threadId,
      [key, { ...key, requestId: "secret-2" }],
      async () => {
        stored++;
        current = false;
        return { file: "/local/secrets/files/0123456789abcdef0123456789abcdef" };
      },
      () => current,
    );
    expect(result).toEqual({ reason: "cancelled" });
    expect(stored).toBe(1);
  });

  it("drops the transport error even if it contains the input", async () => {
    const result = await preparePastedSecretMessage(
      "draft",
      threadId,
      [key],
      async () => {
        throw new Error(Redacted.value(key.value));
      },
      () => true,
    );
    expect(result).toEqual({ reason: "store_failed" });
  });
});
