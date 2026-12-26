// @effect-diagnostics globalTimers:off globalDate:off -- Renderer IME composition guard runs in browser DOM outside Effect runtime.
import type {
  QuickComposerAgentAction,
  QuickComposerAttachmentInput,
  QuickComposerTarget,
} from "@t3tools/contracts";

import type {
  QuickComposerPreloadBridge,
  QuickComposerStrings,
  QuickComposerWindowSnapshot,
} from "./quickComposerProtocol.ts";

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024;
const IME_COMPOSITION_END_GUARD_MS = 120;

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".heic",
]);

function inferDroppedMimeType(file: File): string {
  if (file.type) return file.type;
  const dot = file.name.lastIndexOf(".");
  if (dot <= 0) return "application/octet-stream";
  const ext = file.name.slice(dot).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    case ".txt":
      return "text/plain";
    case ".md":
      return "text/markdown";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

function isImageFile(name: string, mimeType: string): boolean {
  if (mimeType.toLowerCase().startsWith("image/")) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && IMAGE_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

export function isImeComposingKeyEvent(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  state: { readonly composing: boolean; readonly lastCompositionEndAt: number },
  nowMs: number,
): boolean {
  if (state.composing || event.isComposing || event.keyCode === 229) return true;
  if (
    state.lastCompositionEndAt > 0 &&
    nowMs - state.lastCompositionEndAt < IME_COMPOSITION_END_GUARD_MS
  ) {
    return true;
  }
  return false;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExtensionLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1, dot + 5).toUpperCase();
}

function initialsOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0];
  return first ? first.toUpperCase() : "?";
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read file."));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file."));
    reader.readAsDataURL(blob);
  });
}

function formatPlaceholder(
  strings: QuickComposerStrings,
  target: QuickComposerTarget | null,
  action: QuickComposerAgentAction,
): string {
  if (!target) return strings.placeholderEmpty;
  const template = action === "task" ? strings.placeholderTask : strings.placeholderDm;
  return template.replace("{name}", target.name);
}

function renderAvatar(container: HTMLElement, target: QuickComposerTarget | null): void {
  container.textContent = "";
  if (!target) {
    container.textContent = "·";
    return;
  }
  if (target.avatarUrl) {
    const img = container.ownerDocument.createElement("img");
    img.src = target.avatarUrl;
    img.alt = "";
    img.draggable = false;
    img.addEventListener("error", () => {
      container.textContent = initialsOf(target.name);
    });
    container.appendChild(img);
    return;
  }
  container.textContent = initialsOf(target.name);
}

export interface MountedQuickComposerUi {
  readonly dispose: () => void;
  readonly getState: () => {
    readonly text: string;
    readonly selectedTargetKey: string | null;
    readonly agentAction: QuickComposerAgentAction;
    readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
    readonly pickerOpen: boolean;
    readonly error: string | null;
  };
}

export function mountQuickComposerUi(
  doc: Document,
  bridge: QuickComposerPreloadBridge,
  options?: { readonly now?: () => number },
): MountedQuickComposerUi {
  const now = options?.now ?? (() => Date.now());
  const shell = doc.getElementById("qc-shell") as HTMLElement;
  const card = doc.getElementById("qc-card") as HTMLElement;
  const dropOverlay = doc.getElementById("qc-drop-overlay") as HTMLElement;
  const targetTrigger = doc.getElementById("qc-target-trigger") as HTMLButtonElement;
  const targetAvatar = doc.getElementById("qc-target-avatar") as HTMLElement;
  const modeSwitch = doc.getElementById("qc-mode-switch") as HTMLElement;
  const modeDmBtn = doc.getElementById("qc-mode-dm") as HTMLButtonElement;
  const modeTaskBtn = doc.getElementById("qc-mode-task") as HTMLButtonElement;
  const picker = doc.getElementById("qc-picker") as HTMLElement;
  const pickerList = doc.getElementById("qc-picker-list") as HTMLElement;
  const errorBar = doc.getElementById("qc-error-bar") as HTMLElement;
  const errorText = doc.getElementById("qc-error-text") as HTMLElement;
  const errorActionBtn = doc.getElementById("qc-error-action") as HTMLButtonElement | null;
  const errorSecondaryActionBtn = doc.getElementById(
    "qc-error-secondary-action",
  ) as HTMLButtonElement | null;
  const errorClearBtn = doc.getElementById("qc-error-clear") as HTMLButtonElement;
  const textarea = doc.getElementById("qc-textarea") as HTMLTextAreaElement;
  const attachmentsEl = doc.getElementById("qc-attachments") as HTMLElement;
  const snapBtn = doc.getElementById("qc-snap-btn") as HTMLButtonElement;
  const attachBtn = doc.getElementById("qc-attach-btn") as HTMLButtonElement;
  const sendBtn = doc.getElementById("qc-send-btn") as HTMLButtonElement;

  let snapshot: QuickComposerWindowSnapshot | null = null;
  let text = "";
  let selectedTargetKey: string | null = null;
  let agentAction: QuickComposerAgentAction = "dm";
  let attachments: QuickComposerAttachmentInput[] = [];
  let inlineNotice: { readonly message: string; readonly retryable: boolean } | null = null;
  let pickerOpen = false;
  let pickerActiveIndex = 0;
  let lastFocusNonce = -1;
  let submitting = false;
  let dragDepth = 0;
  let pasteSequence = 0;
  const imeState = { composing: false, lastCompositionEndAt: 0 };

  const currentTargets = (): ReadonlyArray<QuickComposerTarget> =>
    snapshot?.targets.filter((t) => t.kind === "own_agent" && t.ready) ?? [];
  const currentTarget = (): QuickComposerTarget | null => {
    const targets = currentTargets();
    if (targets.length === 0) return null;
    if (selectedTargetKey !== null) {
      const matched = targets.find((target) => target.key === selectedTargetKey);
      if (matched) return matched;
    }
    return null;
  };

  const syncDraftToHost = () => {
    bridge.updateDraft({
      text,
      targetKey: selectedTargetKey,
      agentAction,
      attachments: [...attachments],
    });
  };

  const measureAndResize = () => {
    let nextTextareaHeight = 36;
    if (text.length > 0) {
      textarea.style.height = "36px";
      nextTextareaHeight = Math.max(36, Math.min(156, textarea.scrollHeight));
    }
    textarea.style.height = `${nextTextareaHeight}px`;
    textarea.style.overflowY = nextTextareaHeight >= 156 ? "auto" : "hidden";
    const isMultiline = nextTextareaHeight > 40;
    const isExpanded =
      isMultiline ||
      attachments.length > 0 ||
      (inlineNotice?.message ?? snapshot?.draft.error ?? null) !== null;
    card.dataset.multiline = isMultiline ? "true" : "false";
    card.dataset.expanded = isExpanded ? "true" : "false";
    const height = Math.ceil(shell.getBoundingClientRect().height || shell.scrollHeight);
    if (height > 0) {
      bridge.resize(height);
    }
  };

  const renderPicker = () => {
    const strings = snapshot?.strings;
    if (!strings) return;
    picker.dataset.open = pickerOpen ? "true" : "false";
    targetTrigger.setAttribute("aria-expanded", pickerOpen ? "true" : "false");
    if (!pickerOpen) {
      pickerList.textContent = "";
      return;
    }

    const items = currentTargets();
    if (pickerActiveIndex >= items.length) {
      pickerActiveIndex = Math.max(0, items.length - 1);
    }
    pickerList.textContent = "";

    if (items.length === 0) {
      const empty = doc.createElement("div");
      empty.className = "qc-picker-empty";
      empty.textContent = strings.noAvailableTargets;
      pickerList.appendChild(empty);
      return;
    }

    items.forEach((target, index) => {
      const row = doc.createElement("button");
      row.type = "button";
      row.className = "qc-picker-item";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", target.key === selectedTargetKey ? "true" : "false");
      row.dataset.active = index === pickerActiveIndex ? "true" : "false";
      row.dataset.targetKey = target.key;

      const avatar = doc.createElement("span");
      avatar.className = "qc-avatar";
      renderAvatar(avatar, target);
      row.appendChild(avatar);

      const title = doc.createElement("span");
      title.className = "qc-picker-item-title";
      title.textContent = target.name;
      row.appendChild(title);

      const check = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      check.setAttribute("class", "qc-picker-check");
      check.setAttribute("viewBox", "0 0 16 16");
      check.setAttribute("fill", "none");
      check.setAttribute("aria-hidden", "true");
      const checkPath = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      checkPath.setAttribute("d", "M3.25 8.5L6.5 11.75L12.75 4.75");
      checkPath.setAttribute("stroke", "currentColor");
      checkPath.setAttribute("stroke-width", "1.65");
      checkPath.setAttribute("stroke-linecap", "round");
      checkPath.setAttribute("stroke-linejoin", "round");
      check.appendChild(checkPath);
      row.appendChild(check);

      row.addEventListener("mouseenter", () => {
        pickerActiveIndex = index;
        pickerList.querySelectorAll<HTMLElement>(".qc-picker-item").forEach((el) => {
          el.dataset.active = el === row ? "true" : "false";
        });
      });
      row.addEventListener("click", () => {
        selectTarget(target);
      });

      pickerList.appendChild(row);
    });
  };

  const renderAttachments = () => {
    const strings = snapshot?.strings;
    if (!strings) return;
    attachmentsEl.textContent = "";
    attachmentsEl.dataset.visible = attachments.length > 0 ? "true" : "false";
    for (const attachment of attachments) {
      const chip = doc.createElement("div");
      chip.className = "qc-attachment-chip";
      chip.dataset.attachmentId = attachment.id;

      if (attachment.kind === "image" && attachment.previewDataUrl) {
        const thumb = doc.createElement("img");
        thumb.className = "qc-attachment-thumb";
        thumb.src = attachment.previewDataUrl;
        thumb.alt = attachment.name;
        chip.appendChild(thumb);
      } else {
        const icon = doc.createElement("span");
        icon.className = "qc-attachment-icon";
        icon.textContent = fileExtensionLabel(attachment.name);
        chip.appendChild(icon);
      }

      const name = doc.createElement("span");
      name.className = "qc-attachment-name";
      name.textContent = attachment.name;
      chip.appendChild(name);

      const size = doc.createElement("span");
      size.className = "qc-attachment-size";
      size.textContent = formatByteSize(attachment.sizeBytes);
      chip.appendChild(size);

      const remove = doc.createElement("button");
      remove.type = "button";
      remove.className = "qc-attachment-remove";
      remove.setAttribute("aria-label", strings.removeAttachment);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        attachments = attachments.filter((item) => item.id !== attachment.id);
        syncDraftToHost();
        render();
        textarea.focus();
      });
      chip.appendChild(remove);

      attachmentsEl.appendChild(chip);
    }
  };

  const render = () => {
    if (!snapshot) return;
    const { strings } = snapshot;
    doc.documentElement.dataset.theme = snapshot.dark ? "dark" : "light";
    doc.title = strings.title;
    dropOverlay.textContent = strings.dropFilesHint;
    targetTrigger.setAttribute("aria-label", strings.targetSelectorAriaLabel);
    snapBtn.setAttribute("aria-label", strings.snapCapture);
    snapBtn.title = strings.snapCapture;
    attachBtn.setAttribute("aria-label", strings.attachFiles);
    attachBtn.title = strings.attachFiles;
    errorClearBtn.textContent = strings.clearDraft;
    modeDmBtn.textContent = strings.modeDm;
    modeTaskBtn.textContent = strings.modeTask;

    const target = currentTarget();

    renderAvatar(targetAvatar, target);
    targetTrigger.title = target
      ? `${target.name} · ${strings.hintSwitchTarget}`
      : strings.targetSelectorAriaLabel;

    modeSwitch.hidden = !target;
    modeDmBtn.setAttribute("aria-pressed", agentAction === "dm" ? "true" : "false");
    modeTaskBtn.setAttribute("aria-pressed", agentAction === "task" ? "true" : "false");

    const draftNotice = snapshot.draft.notice ?? null;
    const effectiveMessage =
      inlineNotice?.message ?? snapshot.draft.error ?? draftNotice?.message ?? null;
    const isSendError =
      inlineNotice !== null ? inlineNotice.retryable : snapshot.draft.error !== null;
    const isReauthorizeNotice =
      inlineNotice === null &&
      snapshot.draft.error === null &&
      draftNotice?.action === "reauthorize-screen-recording";
    const isPendingRestartNotice =
      inlineNotice === null &&
      snapshot.draft.error === null &&
      draftNotice?.action === "screen-recording-pending-restart";

    errorBar.dataset.visible = effectiveMessage ? "true" : "false";
    errorText.textContent = effectiveMessage
      ? isSendError
        ? `${effectiveMessage} · ${strings.retryHint}`
        : effectiveMessage
      : "";
    if (errorActionBtn) {
      errorActionBtn.hidden = !isReauthorizeNotice && !isPendingRestartNotice;
      errorActionBtn.textContent = isPendingRestartNotice
        ? strings.restartClub
        : strings.reauthorizeScreen;
    }
    if (errorSecondaryActionBtn) {
      errorSecondaryActionBtn.hidden = !isPendingRestartNotice;
      errorSecondaryActionBtn.textContent = strings.openSystemSettings;
    }
    if (isSendError) {
      errorClearBtn.hidden = false;
      errorClearBtn.textContent = strings.clearDraft;
    } else if (effectiveMessage !== null && (inlineNotice !== null || draftNotice !== null)) {
      errorClearBtn.hidden = false;
      errorClearBtn.textContent = strings.dismissNotice;
    } else {
      errorClearBtn.hidden = true;
    }
    snapBtn.setAttribute("aria-pressed", snapshot.snapActive ? "true" : "false");

    textarea.placeholder = formatPlaceholder(strings, target, agentAction);
    if (textarea.value !== text) {
      textarea.value = text;
    }

    const canSend =
      !submitting &&
      target !== null &&
      target.ready &&
      (text.trim().length > 0 || attachments.length > 0);
    const sendLabel = agentAction === "task" ? strings.sendTask : strings.sendDm;
    sendBtn.disabled = !canSend;
    sendBtn.setAttribute("aria-label", sendLabel);
    sendBtn.title = `${sendLabel} (${strings.hintSend})`;

    renderPicker();
    renderAttachments();
    measureAndResize();
  };

  const selectTarget = (target: QuickComposerTarget) => {
    selectedTargetKey = target.key;
    pickerOpen = false;
    inlineNotice = null;
    syncDraftToHost();
    render();
    textarea.focus();
  };

  const cycleTarget = (direction: 1 | -1) => {
    const targets = currentTargets();
    if (!targets.length) return;
    const currentIndex = targets.findIndex((target) => target.key === selectedTargetKey);
    const base = currentIndex === -1 && direction === -1 ? 0 : currentIndex;
    const nextIndex = (base + direction + targets.length) % targets.length;
    const next = targets[nextIndex];
    if (!next) return;
    selectedTargetKey = next.key;
    inlineNotice = null;
    syncDraftToHost();
    render();
  };

  const setAgentAction = (next: QuickComposerAgentAction) => {
    if (agentAction === next) return;
    agentAction = next;
    inlineNotice = null;
    syncDraftToHost();
    render();
    textarea.focus();
  };

  const togglePicker = (open?: boolean) => {
    pickerOpen = open ?? !pickerOpen;
    if (pickerOpen) {
      const items = currentTargets();
      const idx = items.findIndex((target) => target.key === selectedTargetKey);
      pickerActiveIndex = idx >= 0 ? idx : 0;
      render();
      pickerList.focus();
    } else {
      render();
      textarea.focus();
    }
  };

  const submitCurrent = async () => {
    const target = currentTarget();
    if (submitting || !target) return;
    const strings = snapshot?.strings;
    if (!target.ready) {
      inlineNotice = {
        message: strings?.targetNotReady ?? "Setup required",
        retryable: false,
      };
      render();
      return;
    }
    if (text.trim().length === 0 && attachments.length === 0) return;

    submitting = true;
    inlineNotice = null;
    render();
    try {
      const result = await bridge.submit({
        targetKey: target.key,
        agentAction,
        text,
        attachments: [...attachments],
      });
      if (!result.accepted) {
        inlineNotice = {
          message: result.error ?? strings?.errorSendFailed ?? "Could not send the message.",
          retryable: true,
        };
        render();
        return;
      }
      text = "";
      attachments = [];
      inlineNotice = null;
      pickerOpen = false;
      render();
    } catch (error) {
      inlineNotice = {
        message:
          error instanceof Error
            ? error.message
            : (strings?.errorSendFailed ?? "Could not send the message."),
        retryable: true,
      };
      render();
    } finally {
      submitting = false;
      render();
    }
  };

  const addAttachments = (
    incoming: ReadonlyArray<QuickComposerAttachmentInput>,
    warning: string | null,
  ) => {
    if (warning) {
      inlineNotice = { message: warning, retryable: false };
    }
    if (incoming.length > 0) {
      const remaining = Math.max(0, MAX_ATTACHMENTS - attachments.length);
      attachments = [...attachments, ...incoming.slice(0, remaining)];
      syncDraftToHost();
    }
    render();
  };

  const applySnapshot = (next: QuickComposerWindowSnapshot) => {
    const previousFocusNonce = lastFocusNonce;
    snapshot = next;
    const shouldHydrateDraft =
      previousFocusNonce === -1 ||
      (next.focusNonce !== previousFocusNonce &&
        (next.draft.error !== null ||
          (text.length === 0 &&
            attachments.length === 0 &&
            (next.draft.text.length > 0 || next.draft.attachments.length > 0))));
    if (shouldHydrateDraft) {
      text = next.draft.text;
      attachments = [...next.draft.attachments];
    } else if (
      next.focusNonce !== previousFocusNonce &&
      next.draft.attachments.length > attachments.length
    ) {
      attachments = [...next.draft.attachments];
    }
    if (previousFocusNonce === -1 || next.focusNonce !== previousFocusNonce) {
      // A live capture refocuses the window before the first edit has saved the displayed target.
      // A reordered roster must not redirect the screenshot to a different Agent.
      if (
        next.draft.targetKey !== null ||
        selectedTargetKey === null ||
        (!text && !attachments.length)
      ) {
        selectedTargetKey = next.draft.targetKey ?? next.selectedTargetKey;
        agentAction = next.agentAction;
      }
      pickerOpen = false;
      inlineNotice = null;
    } else if (
      selectedTargetKey === null &&
      next.draft.targetKey === null &&
      next.selectedTargetKey !== null
    ) {
      // The roster can arrive after the window opens. Never replace a remembered selection.
      selectedTargetKey = next.selectedTargetKey;
      if (!text && !attachments.length) agentAction = next.agentAction;
    }
    render();
    if (next.focusNonce !== previousFocusNonce) {
      lastFocusNonce = next.focusNonce;
      textarea.focus();
      const length = textarea.value.length;
      textarea.setSelectionRange(length, length);
    }
  };

  const onTextareaInput = () => {
    text = textarea.value;
    if (inlineNotice) inlineNotice = null;
    syncDraftToHost();
    render();
  };

  const onCompositionStart = () => {
    imeState.composing = true;
  };

  const onCompositionEnd = () => {
    imeState.composing = false;
    imeState.lastCompositionEndAt = now();
  };

  const onTextareaKeyDown = (event: KeyboardEvent) => {
    if (isImeComposingKeyEvent(event, imeState, now())) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (pickerOpen) {
        togglePicker(false);
      } else {
        bridge.hide();
      }
      return;
    }
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      cycleTarget(event.shiftKey ? -1 : 1);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      togglePicker();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      syncDraftToHost();
      void bridge.startSnap().catch(() => undefined);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "m") {
      if (currentTarget()) {
        event.preventDefault();
        setAgentAction(agentAction === "dm" ? "task" : "dm");
      }
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      void submitCurrent();
    }
  };

  const readFilesAsAttachments = async (
    files: ReadonlyArray<File>,
    source: "paste" | "drop",
  ): Promise<{
    readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
    readonly warning: string | null;
  }> => {
    const strings = snapshot?.strings;
    const added: QuickComposerAttachmentInput[] = [];
    let warning: string | null = null;
    for (const file of files) {
      if (attachments.length + added.length >= MAX_ATTACHMENTS) {
        warning = (
          strings?.errorMaxAttachments ?? "Up to {count} attachments can be sent at once."
        ).replace("{count}", String(MAX_ATTACHMENTS));
        break;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        warning = (
          strings?.errorAttachmentTooLarge ?? "{name} exceeds the maximum attachment size."
        ).replace("{name}", file.name || "attachment");
        continue;
      }
      try {
        const dataUrl = await readBlobAsDataUrl(file);
        const commaIndex = dataUrl.indexOf(",");
        if (commaIndex === -1) continue;
        const dataBase64 = dataUrl.slice(commaIndex + 1);
        const mimeType = source === "paste" ? file.type || "image/png" : inferDroppedMimeType(file);
        const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
        const name =
          file.name?.trim() || (source === "paste" ? `clipboard-${now()}.${ext}` : `file-${now()}`);
        const isImage = source === "paste" || isImageFile(name, mimeType);
        pasteSequence += 1;
        added.push({
          id: `${source}-${now()}-${pasteSequence}`,
          name,
          mimeType,
          sizeBytes: file.size,
          kind: isImage ? "image" : "file",
          dataBase64,
          ...(isImage && file.size <= MAX_PREVIEW_IMAGE_BYTES ? { previewDataUrl: dataUrl } : {}),
        });
      } catch {
        warning =
          source === "paste"
            ? (strings?.errorReadPastedImage ?? "Could not read pasted image.")
            : (strings?.errorAttachDroppedFiles ?? "Could not attach dropped files.");
      }
    }
    return { attachments: added, warning };
  };

  const onTextareaPaste = (event: ClipboardEvent) => {
    const clipboardItems = event.clipboardData?.items;
    if (!clipboardItems || clipboardItems.length === 0) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(clipboardItems)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;
    event.preventDefault();

    void readFilesAsAttachments(imageFiles, "paste").then(({ attachments: added, warning }) => {
      addAttachments(added, warning);
    });
  };

  const onPickerListKeyDown = (event: KeyboardEvent) => {
    if (isImeComposingKeyEvent(event, imeState, now())) return;
    const items = currentTargets();
    if (event.key === "Escape") {
      event.preventDefault();
      togglePicker(false);
      return;
    }
    if (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      if (items.length > 0) {
        pickerActiveIndex = (pickerActiveIndex + 1) % items.length;
        renderPicker();
      }
      return;
    }
    if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      if (items.length > 0) {
        pickerActiveIndex = (pickerActiveIndex - 1 + items.length) % items.length;
        renderPicker();
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const chosen = items[pickerActiveIndex];
      if (chosen) selectTarget(chosen);
    }
  };

  const onDragEnter = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    card.dataset.dragging = "true";
  };

  const onDragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      card.dataset.dragging = "false";
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    dragDepth = 0;
    card.dataset.dragging = "false";
    const items = Array.from(event.dataTransfer?.items ?? []);
    const files: File[] = [];
    if (items.length > 0) {
      for (const item of items) {
        if (item.kind !== "file") continue;
        const entry = (
          item as DataTransferItem & {
            webkitGetAsEntry?: () => { readonly isDirectory?: boolean } | null;
          }
        ).webkitGetAsEntry?.();
        if (entry?.isDirectory) continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    } else {
      files.push(...Array.from(event.dataTransfer?.files ?? []));
    }
    if (files.length === 0) return;
    void readFilesAsAttachments(files, "drop").then(
      ({ attachments: added, warning }) => addAttachments(added, warning),
      () =>
        addAttachments(
          [],
          snapshot?.strings.errorAttachDroppedFiles ?? "Could not attach dropped files.",
        ),
    );
  };

  const onGlobalKeyDown = (event: KeyboardEvent) => {
    if (isImeComposingKeyEvent(event, imeState, now())) return;
    if (event.key === "Escape" && event.target !== textarea && event.target !== pickerList) {
      event.preventDefault();
      if (pickerOpen) togglePicker(false);
      else bridge.hide();
    }
  };

  const onDocPointerDown = (event: MouseEvent) => {
    if (!pickerOpen) return;
    const target = event.target as Node | null;
    if (target && !picker.contains(target) && !targetTrigger.contains(target)) {
      togglePicker(false);
    }
  };

  const onTargetTriggerClick = () => togglePicker();
  const onModeDmClick = () => setAgentAction("dm");
  const onModeTaskClick = () => setAgentAction("task");
  const onSendClick = () => void submitCurrent();
  const onSnapClick = () => {
    syncDraftToHost();
    void bridge.startSnap().catch(() => undefined);
  };
  const onAttachClick = () => {
    void bridge.pickFiles().then(
      (result) => addAttachments(result.attachments, result.warning),
      () => addAttachments([], snapshot?.strings.errorAttachFiles ?? "Could not attach files."),
    );
  };
  const onErrorActionClick = () => {
    const action = snapshot?.draft.notice?.action;
    if (action === "screen-recording-pending-restart") {
      void bridge.relaunchApp?.().catch(() => undefined);
      return;
    }
    void bridge.reauthorizeScreen?.().catch(() => undefined);
  };
  const onErrorSecondaryActionClick = () => {
    void bridge.openScreenSettings?.().catch(() => undefined);
  };
  const onErrorClearClick = () => {
    const isSendError =
      inlineNotice !== null ? inlineNotice.retryable : (snapshot?.draft.error ?? null) !== null;
    inlineNotice = null;
    if (isSendError) {
      text = "";
      attachments = [];
      syncDraftToHost();
    }
    bridge.clearError();
    render();
    textarea.focus();
  };

  textarea.addEventListener("input", onTextareaInput);
  textarea.addEventListener("compositionstart", onCompositionStart);
  textarea.addEventListener("compositionend", onCompositionEnd);
  textarea.addEventListener("keydown", onTextareaKeyDown);
  textarea.addEventListener("paste", onTextareaPaste);
  pickerList.addEventListener("keydown", onPickerListKeyDown);
  targetTrigger.addEventListener("click", onTargetTriggerClick);
  modeDmBtn.addEventListener("click", onModeDmClick);
  modeTaskBtn.addEventListener("click", onModeTaskClick);
  sendBtn.addEventListener("click", onSendClick);
  snapBtn.addEventListener("click", onSnapClick);
  attachBtn.addEventListener("click", onAttachClick);
  errorActionBtn?.addEventListener("click", onErrorActionClick);
  errorSecondaryActionBtn?.addEventListener("click", onErrorSecondaryActionClick);
  errorClearBtn.addEventListener("click", onErrorClearClick);
  card.addEventListener("dragenter", onDragEnter);
  card.addEventListener("dragover", onDragOver);
  card.addEventListener("dragleave", onDragLeave);
  card.addEventListener("drop", onDrop);
  doc.addEventListener("keydown", onGlobalKeyDown);
  doc.addEventListener("mousedown", onDocPointerDown);

  const unsubscribeSnapshot = bridge.onSnapshot(applySnapshot);
  void bridge.getSnapshot().then(applySnapshot, () => undefined);

  return {
    dispose: () => {
      unsubscribeSnapshot();
      textarea.removeEventListener("input", onTextareaInput);
      textarea.removeEventListener("compositionstart", onCompositionStart);
      textarea.removeEventListener("compositionend", onCompositionEnd);
      textarea.removeEventListener("keydown", onTextareaKeyDown);
      textarea.removeEventListener("paste", onTextareaPaste);
      pickerList.removeEventListener("keydown", onPickerListKeyDown);
      targetTrigger.removeEventListener("click", onTargetTriggerClick);
      modeDmBtn.removeEventListener("click", onModeDmClick);
      modeTaskBtn.removeEventListener("click", onModeTaskClick);
      sendBtn.removeEventListener("click", onSendClick);
      snapBtn.removeEventListener("click", onSnapClick);
      attachBtn.removeEventListener("click", onAttachClick);
      errorActionBtn?.removeEventListener("click", onErrorActionClick);
      errorSecondaryActionBtn?.removeEventListener("click", onErrorSecondaryActionClick);
      errorClearBtn.removeEventListener("click", onErrorClearClick);
      card.removeEventListener("dragenter", onDragEnter);
      card.removeEventListener("dragover", onDragOver);
      card.removeEventListener("dragleave", onDragLeave);
      card.removeEventListener("drop", onDrop);
      doc.removeEventListener("keydown", onGlobalKeyDown);
      doc.removeEventListener("mousedown", onDocPointerDown);
    },
    getState: () => ({
      text,
      selectedTargetKey,
      agentAction,
      attachments: [...attachments],
      pickerOpen,
      error:
        inlineNotice?.message ?? snapshot?.draft.error ?? snapshot?.draft.notice?.message ?? null,
    }),
  };
}
