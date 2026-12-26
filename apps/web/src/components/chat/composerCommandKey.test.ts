import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { composerCommandKeyHandler } from "./composerCommandKey";
import { promptSuggestionToAccept } from "./usePromptSuggestion";

function keyEvent(key: string, overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 0,
    ...overrides,
  } as KeyboardEvent;
}

function setup(draft: string) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const onSelectComposerItem = vi.fn();
  const dismissPromptSuggestion = vi.fn();
  const input: Parameters<typeof composerCommandKeyHandler>[0] = {
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewOpen: false,
      previewFocus: false,
      composerFocus: true,
      isWeb: true,
      isDesktop: false,
    }),
    sendShortcut: "enter",
    routeKind: "server",
    phase: "ready",
    canSteer: false,
    followUpBehavior: "queue",
    isSoftwareKeyboardOpen: false,
    isLiteralPendingAnswer: false,
    pendingUserInputs: [],
    readPromptHistory: () => [],
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: {
      environmentId: EnvironmentId.make("environment:test"),
      threadId: ThreadId.make("thread:test"),
    },
    promptRef: { current: draft },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerEditorRef: { current: null },
    composerMenuOpenRef: { current: false },
    composerMenuItemsRef: { current: [] },
    activeComposerMenuItemRef: { current: null },
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    setComposerHighlightedItemId: vi.fn(),
    dismissComposerTrigger: vi.fn(),
    nudgeComposerMenuHighlight: vi.fn(),
    onSelectComposerItem,
    resolveActiveComposerTrigger: () => ({ trigger: null }),
    readComposerSnapshot: () => ({ value: draft }),
    applyPromptReplacement,
    submitComposer,
    promptSuggestion: "Run the checks",
    dismissPromptSuggestion,
  };
  return { input, applyPromptReplacement, submitComposer, onSelectComposerItem };
}

describe("prompt suggestion acceptance", () => {
  it("offers acceptance only when a suggestion exists and the draft is empty", () => {
    expect(promptSuggestionToAccept("Run the checks", "")).toBe("Run the checks");
    expect(promptSuggestionToAccept("Run the checks", "draft")).toBeNull();
    expect(promptSuggestionToAccept(null, "")).toBeNull();
  });

  it.each(["Tab", "ArrowRight"])("accepts the suggestion with plain %s", (key) => {
    const { input, applyPromptReplacement, submitComposer } = setup("");
    const onKey = composerCommandKeyHandler(input);

    expect(onKey(key, keyEvent(key))).toBe(true);
    expect(applyPromptReplacement).toHaveBeenCalledWith(0, 0, "Run the checks");
    expect(submitComposer).not.toHaveBeenCalled();
  });

  it("leaves modified keys, IME composition, non-empty drafts, and active menus to the editor", () => {
    const { input, applyPromptReplacement, onSelectComposerItem } = setup("");
    const onKey = composerCommandKeyHandler(input);
    for (const modifier of ["shiftKey", "ctrlKey", "altKey", "metaKey", "isComposing"] as const) {
      expect(onKey("ArrowRight", keyEvent("ArrowRight", { [modifier]: true }))).toBe(false);
    }
    expect(onKey("ArrowRight", keyEvent("ArrowRight", { keyCode: 229 }))).toBe(false);
    expect(onSelectComposerItem).not.toHaveBeenCalled();
    expect(applyPromptReplacement).not.toHaveBeenCalled();

    for (const overrides of [
      { promptSuggestion: null },
      { promptRef: { current: "my draft" } },
      {
        resolveActiveComposerTrigger: () => ({
          trigger: { kind: "slash-command" as const, query: "", rangeStart: 0, rangeEnd: 1 },
        }),
      },
    ]) {
      const guarded = composerCommandKeyHandler({ ...input, ...overrides });
      expect(guarded("ArrowRight", keyEvent("ArrowRight"))).toBe(false);
    }
    expect(applyPromptReplacement).not.toHaveBeenCalled();
  });
});

describe("composer @ menu keyboard navigation", () => {
  it("delegates plain navigation/selection while ignoring IME composition and modified keys", () => {
    const { input, onSelectComposerItem } = setup("@");
    const nudgeComposerMenuHighlight = vi.fn();
    const items = [
      { id: "club-agent:a", label: "A酱" },
      { id: "club-agent:b", label: "B酱" },
    ].map((item) => ({
      ...item,
      type: "club-agent" as const,
      agentId: item.id,
      agent: { name: item.label, avatarUrl: "" },
      description: "Agent",
    }));

    input.composerMenuOpenRef.current = true;
    input.composerMenuItemsRef.current = items;
    input.activeComposerMenuItemRef.current = items[1]!;

    const onKey = composerCommandKeyHandler({
      ...input,
      nudgeComposerMenuHighlight,
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "path", query: "", rangeStart: 0, rangeEnd: 1 },
      }),
    });

    // IME composition and modified keys must not hijack menu navigation
    expect(onKey("ArrowDown", keyEvent("ArrowDown", { isComposing: true }))).toBe(false);
    expect(onKey("ArrowDown", keyEvent("ArrowDown", { keyCode: 229 }))).toBe(false);
    expect(onKey("ArrowDown", keyEvent("ArrowDown", { shiftKey: true }))).toBe(false);
    expect(onKey("ArrowUp", keyEvent("ArrowUp", { metaKey: true }))).toBe(false);
    expect(onKey("Enter", keyEvent("Enter", { shiftKey: true }))).toBe(false);
    expect(nudgeComposerMenuHighlight).not.toHaveBeenCalled();
    expect(onSelectComposerItem).not.toHaveBeenCalled();

    // Plain arrows delegate highlight nudge; Enter/Tab select the active item
    expect(onKey("ArrowDown", keyEvent("ArrowDown"))).toBe(true);
    expect(onKey("ArrowUp", keyEvent("ArrowUp"))).toBe(true);
    expect(nudgeComposerMenuHighlight.mock.calls).toEqual([["ArrowDown"], ["ArrowUp"]]);
    expect(onKey("Enter", keyEvent("Enter"))).toBe(true);
    expect(onKey("Tab", keyEvent("Tab"))).toBe(true);
    expect(onSelectComposerItem.mock.calls).toEqual([[items[1]], [items[1]]]);
  });
});
