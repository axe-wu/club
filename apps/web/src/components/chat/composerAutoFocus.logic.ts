import { isCommandPaletteOpen } from "../../commandPaletteBus";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "./composerFocusRedirect";

const AUTO_FOCUS_HIDDEN_ROOT_SELECTOR = '[inert], [aria-hidden="true"], [hidden], .hidden';

const AUTO_FOCUS_EDITABLE_SELECTOR = [TYPE_TO_FOCUS_EDITABLE_SELECTOR, '[contenteditable=""]'].join(
  ",",
);

// Closed or closing popups can stay mounted during exit animations; block only open layers.
export const AUTO_FOCUS_BLOCKING_OVERLAY_SELECTOR = [
  '[role="dialog"][aria-modal="true"]:not([data-ending-style])',
  '[data-slot="alert-dialog-popup"][data-open]',
  '[data-slot="command-dialog-popup"][data-open]',
  '[data-slot="dialog-popup"][data-open]',
  '[data-slot="sheet-popup"][data-open]',
  '[data-slot="sidebar"][data-mobile="true"][data-open]',
  '[data-slot="menu-popup"][data-open]',
  '[data-slot="select-popup"][data-open]',
  '[data-slot="popover-popup"][data-open]',
  '[data-slot="combobox-popup"][data-open]',
  '[data-slot="autocomplete-popup"][data-open]',
  "[data-mcp-app-fullscreen]",
].join(",");

const COMPOSER_EDITOR_SELECTOR = '[data-testid="composer-editor"]';
const DRAFT_PROJECT_TRIGGER_SELECTOR = "[data-draft-project-trigger]";

export interface AutoFocusElementLike {
  readonly shadowRoot?: { readonly activeElement: AutoFocusElementLike | null } | null;
  closest(selector: string): unknown;
  matches(selector: string): boolean;
}

interface AutoFocusDocumentLike {
  readonly activeElement: AutoFocusElementLike | null;
  querySelector(selector: string): unknown;
}

export interface AutoFocusRootLike extends AutoFocusElementLike {
  readonly isConnected: boolean;
  readonly ownerDocument: AutoFocusDocumentLike;
  contains(other: unknown): boolean;
}

export function isEmbeddedSideChat(embeddedMode: SideChatParentPanel | true | undefined): boolean {
  return embeddedMode !== undefined && embeddedMode !== true;
}

export function shouldEnableChatViewAutoFocus(input: {
  readonly embeddedMode: SideChatParentPanel | true | undefined;
  readonly inClubSidePanel: boolean;
  readonly readOnly: boolean;
  readonly canOperateThread: boolean;
  readonly composerMounted: boolean;
  readonly hiddenThread: boolean;
  readonly backgroundThread: boolean;
  readonly isCoarsePointer: boolean;
  readonly isMobileViewport: boolean;
}): boolean {
  if (isEmbeddedSideChat(input.embeddedMode)) return false;
  if (input.readOnly || !input.canOperateThread || !input.composerMounted) return false;
  if (input.hiddenThread) return false;
  if (input.isCoarsePointer || input.isMobileViewport) return false;
  // Right-panel Club personal tasks set BackgroundThreadContext=true to suppress global shortcuts;
  // their visibility and occlusion state comes from HiddenThreadContext.
  const isClubSidePanelTask = input.embeddedMode === true && input.inClubSidePanel;
  if (input.backgroundThread && !isClubSidePanelTask) return false;
  return true;
}

export function shouldEnableChatViewPasteToFocus(input: {
  readonly embeddedMode: SideChatParentPanel | true | undefined;
  readonly inClubSidePanel: boolean;
  readonly readOnly: boolean;
  readonly canOperateThread: boolean;
  readonly hiddenThread: boolean;
  readonly backgroundThread: boolean;
}): boolean {
  if (isEmbeddedSideChat(input.embeddedMode)) return false;
  if (input.inClubSidePanel) return false;
  if (input.readOnly || !input.canOperateThread) return false;
  if (input.hiddenThread || input.backgroundThread) return false;
  return true;
}

export function shouldEnableRoomComposerAutoFocus(input: {
  readonly visible: boolean;
  readonly hidden: boolean;
  readonly isCoarsePointer: boolean;
  readonly isMobileViewport: boolean;
}): boolean {
  return input.visible && !input.hidden && !input.isCoarsePointer && !input.isMobileViewport;
}

function deepestActiveElement(element: AutoFocusElementLike | null): AutoFocusElementLike | null {
  let current = element;
  while (current?.shadowRoot?.activeElement) {
    current = current.shadowRoot.activeElement;
  }
  return current;
}

/**
 * Guards automatic composer focus when opening or switching a conversation/task so it never
 * steals focus from hidden/occluded panels, open dialogs/menus/popovers, command palette,
 * model picker, search inputs, rename inputs, or another editable field.
 */
export function canAutoFocusComposer(
  root: AutoFocusRootLike | null,
  options?: {
    readonly isCommandPaletteOpen?: () => boolean;
    readonly isModelPickerOpen?: () => boolean;
  },
): boolean {
  if (!root || !root.isConnected) return false;
  if (root.closest(AUTO_FOCUS_HIDDEN_ROOT_SELECTOR) !== null) return false;
  if ((options?.isCommandPaletteOpen ?? isCommandPaletteOpen)()) return false;
  if ((options?.isModelPickerOpen ?? isModelPickerOpen)()) return false;
  if (root.ownerDocument.querySelector(AUTO_FOCUS_BLOCKING_OVERLAY_SELECTOR) !== null) {
    return false;
  }

  const active = deepestActiveElement(root.ownerDocument.activeElement);
  if (!active) return true;
  if (active.matches(DRAFT_PROJECT_TRIGGER_SELECTOR)) return false;
  if (active.closest(AUTO_FOCUS_EDITABLE_SELECTOR) !== null) {
    return root.contains(active) && active.closest(COMPOSER_EDITOR_SELECTOR) !== null;
  }
  return true;
}
