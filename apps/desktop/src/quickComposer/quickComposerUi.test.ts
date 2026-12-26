import { EnvironmentId, type QuickComposerTarget } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { buildQuickComposerHtml, buildQuickComposerStrings } from "./quickComposerHtml.ts";
import type {
  QuickComposerDraftUpdate,
  QuickComposerPreloadBridge,
  QuickComposerSubmitInput,
  QuickComposerWindowSnapshot,
} from "./quickComposerProtocol.ts";
import { EMPTY_QUICK_COMPOSER_DRAFT } from "./quickComposerState.ts";
import { isImeComposingKeyEvent, mountQuickComposerUi } from "./quickComposerUi.ts";

const ENV_ID = EnvironmentId.make("env-local");

const SAMPLE_TARGETS: ReadonlyArray<QuickComposerTarget> = [
  {
    kind: "own_agent",
    key: `own_agent:${ENV_ID}:alpha`,
    environmentId: ENV_ID,
    agentId: "alpha",
    name: "Alpha",
    ready: true,
  },
  {
    kind: "own_agent",
    key: "own_agent:remote:beta",
    environmentId: EnvironmentId.make("remote"),
    agentId: "beta",
    name: "Beta",
    ready: true,
  },
];

function makeSnapshot(
  overrides: Partial<QuickComposerWindowSnapshot> = {},
): QuickComposerWindowSnapshot {
  return {
    dark: true,
    platform: "darwin",
    strings: buildQuickComposerStrings(),
    targets: SAMPLE_TARGETS,
    selectedTargetKey: SAMPLE_TARGETS[0]!.key,
    agentAction: "dm",
    draft: EMPTY_QUICK_COMPOSER_DRAFT,
    focusNonce: 1,
    ...overrides,
  };
}

function setupUi(
  initialSnapshot: QuickComposerWindowSnapshot = makeSnapshot(),
  nowImpl: () => number = () => 10_000,
) {
  document.documentElement.innerHTML = buildQuickComposerHtml();
  let snapshotListener: ((snapshot: QuickComposerWindowSnapshot) => void) | null = null;
  const submitted: QuickComposerSubmitInput[] = [];
  const drafts: QuickComposerDraftUpdate[] = [];
  let hideCalls = 0;
  let clearErrorCalls = 0;

  const bridge: QuickComposerPreloadBridge = {
    getSnapshot: vi.fn(async () => initialSnapshot),
    onSnapshot: vi.fn((listener: (snapshot: QuickComposerWindowSnapshot) => void) => {
      snapshotListener = listener;
      return () => {
        snapshotListener = null;
      };
    }),
    submit: vi.fn(async (input: QuickComposerSubmitInput) => {
      submitted.push(input);
      return { accepted: true };
    }),
    updateDraft: vi.fn((draft: QuickComposerDraftUpdate) => {
      drafts.push(draft);
    }),
    clearError: vi.fn(() => {
      clearErrorCalls += 1;
    }),
    hide: vi.fn(() => {
      hideCalls += 1;
    }),
    resize: vi.fn(),
    pickFiles: vi.fn(async () => ({
      attachments: [
        {
          id: "file-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2048,
          kind: "file" as const,
          filePath: "/tmp/spec.pdf",
        },
      ],
      warning: null,
    })),
    startSnap: vi.fn(async () => undefined),
  };

  const mounted = mountQuickComposerUi(document, bridge, { now: nowImpl });
  return {
    mounted,
    bridge,
    submitted,
    drafts,
    pushSnapshot: (next: QuickComposerWindowSnapshot) => snapshotListener?.(next),
    getHideCalls: () => hideCalls,
    getClearErrorCalls: () => clearErrorCalls,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("quickComposerUi (DOM)", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks Enter during CJK IME composition and shortly after compositionend, then submits normally", async () => {
    let clock = 1_000;
    const { mounted, submitted } = setupUi(makeSnapshot(), () => clock);
    await flushMicrotasks();

    const textarea = document.getElementById("qc-textarea") as HTMLTextAreaElement;
    textarea.value = "你好世界";
    textarea.dispatchEvent(new Event("input"));

    // Active compositionstart + Enter must NOT submit.
    textarea.dispatchEvent(new Event("compositionstart"));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toHaveLength(0);

    // keyCode 229 / isComposing must NOT submit.
    expect(
      isImeComposingKeyEvent(
        { isComposing: true, keyCode: 13 },
        { composing: false, lastCompositionEndAt: 0 },
        clock,
      ),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent(
        { isComposing: false, keyCode: 229 },
        { composing: false, lastCompositionEndAt: 0 },
        clock,
      ),
    ).toBe(true);

    // Enter immediately after compositionend (within 120ms guard) must NOT submit.
    textarea.dispatchEvent(new Event("compositionend"));
    clock += 30;
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toHaveLength(0);

    // Shift+Enter inserts a newline and must NOT submit.
    clock += 300;
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
    );
    await flushMicrotasks();
    expect(submitted).toHaveLength(0);

    // Normal Enter after guard submits the message.
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.text).toBe("你好世界");
    expect(submitted[0]!.agentAction).toBe("dm");

    mounted.dispose();
  });

  it("hydrates a late roster once and never reroutes a draft when the selected Agent disappears", async () => {
    const { mounted, pushSnapshot, submitted } = setupUi(
      makeSnapshot({ targets: [], selectedTargetKey: null }),
    );
    await flushMicrotasks();
    const recipient = SAMPLE_TARGETS[1]!;
    pushSnapshot(makeSnapshot({ selectedTargetKey: recipient.key, agentAction: "task" }));
    expect(mounted.getState().selectedTargetKey).toBe(recipient.key);
    expect(mounted.getState().agentAction).toBe("task");
    const textarea = document.getElementById("qc-textarea") as HTMLTextAreaElement;
    textarea.value = "private draft";
    textarea.dispatchEvent(new Event("input"));
    pushSnapshot(makeSnapshot({ targets: [SAMPLE_TARGETS[0]!] }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toEqual([]);
    expect(mounted.getState().text).toBe("private draft");
    mounted.dispose();
  });

  it("does not redirect a first screenshot when the default Agent leaves during capture", async () => {
    const { mounted, pushSnapshot, submitted } = setupUi();
    await flushMicrotasks();
    const other = SAMPLE_TARGETS[1]!;
    const roster = { targets: [other], selectedTargetKey: other.key };
    pushSnapshot(makeSnapshot(roster));
    pushSnapshot(
      makeSnapshot({
        ...roster,
        focusNonce: 2,
        draft: {
          ...EMPTY_QUICK_COMPOSER_DRAFT,
          attachments: [
            {
              id: "snap-1",
              kind: "image",
              name: "snap.png",
              mimeType: "image/png",
              sizeBytes: 1,
              dataBase64: "AQ==",
            },
          ],
        },
      }),
    );
    document
      .getElementById("qc-textarea")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toEqual([]);
    expect(mounted.getState().attachments).toHaveLength(1);
    mounted.dispose();
  });

  it("switches targets with Tab, toggles DM/Task mode for own agents, and hides on Esc", async () => {
    const { mounted, submitted, getHideCalls } = setupUi();
    await flushMicrotasks();

    const textarea = document.getElementById("qc-textarea") as HTMLTextAreaElement;
    const modeSwitch = document.getElementById("qc-mode-switch") as HTMLElement;
    const modeTaskBtn = document.getElementById("qc-mode-task") as HTMLButtonElement;

    expect(modeSwitch.hidden).toBe(false);
    modeTaskBtn.click();
    expect(mounted.getState().agentAction).toBe("task");

    // Tab can select an Agent on another machine.
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(mounted.getState().selectedTargetKey).toBe("own_agent:remote:beta");
    expect(modeSwitch.hidden).toBe(false);

    // Shift+Tab cycles back to own_agent.
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
    );
    expect(mounted.getState().selectedTargetKey).toBe(SAMPLE_TARGETS[0]!.key);
    expect(modeSwitch.hidden).toBe(false);

    textarea.value = "Build the quick composer";
    textarea.dispatchEvent(new Event("input"));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted[0]!.agentAction).toBe("task");

    // Esc hides the floating window.
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getHideCalls()).toBe(1);

    mounted.dispose();
  });

  it("attaches files, allows removing an attachment, and restores failed drafts", async () => {
    const { mounted, submitted, pushSnapshot, getClearErrorCalls } = setupUi();
    await flushMicrotasks();

    const attachBtn = document.getElementById("qc-attach-btn") as HTMLButtonElement;
    attachBtn.click();
    await flushMicrotasks();

    expect(mounted.getState().attachments).toHaveLength(1);
    expect(document.querySelectorAll(".qc-attachment-chip")).toHaveLength(1);

    const removeBtn = document.querySelector(".qc-attachment-remove") as HTMLButtonElement;
    removeBtn.click();
    expect(mounted.getState().attachments).toHaveLength(0);

    // Simulate failed background delivery pushing preserved draft + error banner.
    pushSnapshot(
      makeSnapshot({
        dark: false,
        focusNonce: 2,
        draft: {
          text: "Retry this message",
          targetKey: "hub_room:group-1",
          agentAction: "dm",
          attachments: [],
          error: "Club chats are not connected.",
        },
        selectedTargetKey: "hub_room:group-1",
      }),
    );

    expect(document.documentElement.dataset.theme).toBe("light");
    const textarea = document.getElementById("qc-textarea") as HTMLTextAreaElement;
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushMicrotasks();
    expect(submitted).toEqual([]);
    expect(mounted.getState().text).toBe("Retry this message");
    expect(mounted.getState().error).toBe("Club chats are not connected.");
    expect((document.getElementById("qc-error-bar") as HTMLElement).dataset.visible).toBe("true");

    (document.getElementById("qc-error-clear") as HTMLButtonElement).click();
    expect(getClearErrorCalls()).toBe(1);
    expect(mounted.getState().text).toBe("");

    mounted.dispose();
  });

  it("renders Restart Club and Open System Settings actions for pending macOS Screen Recording restart", async () => {
    const reauthorizeScreen = vi.fn(async () => undefined);
    const openScreenSettings = vi.fn(async () => undefined);
    const relaunchApp = vi.fn(async () => undefined);
    document.documentElement.innerHTML = buildQuickComposerHtml();
    const listeners: Array<(snapshot: QuickComposerWindowSnapshot) => void> = [];
    const bridge: QuickComposerPreloadBridge = {
      getSnapshot: vi.fn(async () =>
        makeSnapshot({
          draft: {
            ...EMPTY_QUICK_COMPOSER_DRAFT,
            notice: {
              message: "Screen Recording permission needs to be refreshed.",
              action: "reauthorize-screen-recording",
            },
          },
        }),
      ),
      onSnapshot: (cb) => {
        listeners.push(cb);
        return () => {
          const index = listeners.indexOf(cb);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      submit: vi.fn(async () => ({ accepted: true })),
      updateDraft: vi.fn(),
      clearError: vi.fn(),
      hide: vi.fn(),
      resize: vi.fn(),
      pickFiles: vi.fn(async () => ({ attachments: [], warning: null })),
      startSnap: vi.fn(async () => undefined),
      reauthorizeScreen,
      openScreenSettings,
      relaunchApp,
    };

    const mounted = mountQuickComposerUi(document, bridge);
    await Promise.resolve();

    const primaryBtn = document.getElementById("qc-error-action") as HTMLButtonElement;
    const secondaryBtn = document.getElementById("qc-error-secondary-action") as HTMLButtonElement;
    expect(primaryBtn.hidden).toBe(false);
    expect(primaryBtn.textContent).toBe("Re-authorize");
    expect(secondaryBtn.hidden).toBe(true);
    primaryBtn.click();
    expect(reauthorizeScreen).toHaveBeenCalledTimes(1);

    for (const cb of listeners) {
      cb(
        makeSnapshot({
          draft: {
            ...EMPTY_QUICK_COMPOSER_DRAFT,
            notice: {
              message: "Allow Screen Recording in the system prompt, then restart Club to apply.",
              action: "screen-recording-pending-restart",
            },
          },
        }),
      );
    }

    expect(primaryBtn.hidden).toBe(false);
    expect(primaryBtn.textContent).toBe("Restart Club");
    expect(secondaryBtn.hidden).toBe(false);
    expect(secondaryBtn.textContent).toBe("Open System Settings");
    primaryBtn.click();
    secondaryBtn.click();
    expect(relaunchApp).toHaveBeenCalledTimes(1);
    expect(openScreenSettings).toHaveBeenCalledTimes(1);

    mounted.dispose();
  });
});
