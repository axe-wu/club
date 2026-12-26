import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type { QuickComposerStrings } from "./quickComposerProtocol.ts";

export function buildQuickComposerStrings(): QuickComposerStrings {
  return {
    title: m(msg("Quick Composer")),
    placeholderDm: m(msg("Message {name}…"), { name: "{name}" }),
    placeholderTask: m(msg("Describe a task for {name}…"), { name: "{name}" }),
    placeholderEmpty: m(msg("Write a quick note…")),
    sendDm: m(msg("Send")),
    sendTask: m(msg("Create task")),
    modeDm: m(msg("DM")),
    modeTask: m(msg("Task")),
    targetNotReady: m(msg("Setup required")),
    noAvailableTargets: m(msg("No available Agents")),
    attachFiles: m(msg("Attach files")),
    snapCapture: m(msg("Snap window or element")),
    dropFilesHint: m(msg("Drop files to attach")),
    removeAttachment: m(msg("Remove attachment")),
    clearDraft: m(msg("Clear draft")),
    reauthorizeScreen: m(msg("Re-authorize")),
    openSystemSettings: m(msg("Open System Settings")),
    restartClub: m(msg("Restart Club")),
    dismissNotice: m(msg("Dismiss")),
    hintSwitchTarget: m(msg("Tab switch")),
    hintSend: m(msg("Enter send")),
    targetSelectorAriaLabel: m(msg("Choose recipient")),
    retryHint: m(msg("Press Enter to retry")),
    errorSendFailed: m(msg("Could not send the message.")),
    errorMaxAttachments: m(msg("Up to {count} attachments can be sent at once."), {
      count: "{count}",
    }),
    errorAttachmentTooLarge: m(msg("{name} exceeds the maximum attachment size."), {
      name: "{name}",
    }),
    errorReadPastedImage: m(msg("Could not read pasted image.")),
    errorAttachDroppedFiles: m(msg("Could not attach dropped files.")),
    errorAttachFiles: m(msg("Could not attach files.")),
  };
}

export function buildQuickComposerHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https: blob:;"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Quick Composer</title>
  <style>
    :root {
      color-scheme: light;
      --qc-bg: rgba(255, 255, 255, 0.95);
      --qc-surface: rgba(24, 24, 27, 0.055);
      --qc-surface-hover: rgba(24, 24, 27, 0.095);
      --qc-border: rgba(24, 24, 27, 0.09);
      --qc-border-strong: rgba(24, 24, 27, 0.18);
      --qc-inner-highlight: inset 0 0.5px 0 rgba(255, 255, 255, 0.78);
      --qc-text: #18181b;
      --qc-text-secondary: #52525b;
      --qc-text-muted: #8a8a93;
      --qc-accent: #18181b;
      --qc-accent-fg: #ffffff;
      --qc-accent-soft: rgba(24, 24, 27, 0.08);
      --qc-pill-active-bg: #ffffff;
      --qc-pill-active-shadow: 0 1px 2px rgba(0, 0, 0, 0.09);
      --qc-danger-bg: rgba(239, 68, 68, 0.08);
      --qc-danger-border: rgba(239, 68, 68, 0.18);
      --qc-danger-text: #b91c1c;
      --qc-warn-bg: rgba(245, 158, 11, 0.12);
      --qc-warn-text: #92400e;
      --qc-shadow: 0 12px 34px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06);
    }

    html[data-theme="dark"] {
      color-scheme: dark;
      --qc-bg: rgba(28, 28, 31, 0.94);
      --qc-surface: rgba(255, 255, 255, 0.08);
      --qc-surface-hover: rgba(255, 255, 255, 0.13);
      --qc-border: rgba(255, 255, 255, 0.11);
      --qc-border-strong: rgba(255, 255, 255, 0.22);
      --qc-inner-highlight: inset 0 0.5px 0 rgba(255, 255, 255, 0.09);
      --qc-text: #f4f4f5;
      --qc-text-secondary: #a1a1aa;
      --qc-text-muted: #71717a;
      --qc-accent: #f4f4f5;
      --qc-accent-fg: #18181b;
      --qc-accent-soft: rgba(255, 255, 255, 0.11);
      --qc-pill-active-bg: #3f3f46;
      --qc-pill-active-shadow: 0 1px 2px rgba(0, 0, 0, 0.34);
      --qc-danger-bg: rgba(239, 68, 68, 0.15);
      --qc-danger-border: rgba(239, 68, 68, 0.28);
      --qc-danger-text: #fca5a5;
      --qc-warn-bg: rgba(245, 158, 11, 0.15);
      --qc-warn-text: #fcd34d;
      --qc-shadow: 0 16px 42px rgba(0, 0, 0, 0.52), 0 2px 10px rgba(0, 0, 0, 0.32);
    }

    * {
      box-sizing: border-box;
    }

    html,
    body {
      margin: 0;
      padding: 0;
      background: transparent;
      overflow: hidden;
      font-family: "Geist Variable", "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Text",
        "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      color: var(--qc-text);
    }

    .qc-shell {
      padding: 12px 16px 18px;
      width: 100%;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
    }

    .qc-card {
      position: relative;
      width: 100%;
      display: flex;
      flex-direction: column;
      border-radius: 27px;
      background: var(--qc-bg);
      border: 1px solid var(--qc-border);
      box-shadow: var(--qc-shadow), var(--qc-inner-highlight);
      overflow: hidden;
      backdrop-filter: blur(24px);
    }

    .qc-card[data-expanded="true"] {
      border-radius: 22px;
    }

    .qc-card[data-dragging="true"] {
      border-color: var(--qc-border-strong);
    }

    .qc-drop-overlay {
      position: absolute;
      inset: 5px;
      z-index: 20;
      display: none;
      align-items: center;
      justify-content: center;
      border-radius: 22px;
      border: 1.5px dashed var(--qc-border-strong);
      background: var(--qc-bg);
      color: var(--qc-text);
      font-size: 13px;
      font-weight: 500;
      pointer-events: none;
    }

    .qc-card[data-dragging="true"] .qc-drop-overlay {
      display: flex;
    }

    .qc-error-bar {
      display: none;
      align-items: center;
      gap: 8px;
      padding: 8px 16px;
      background: var(--qc-danger-bg);
      border-bottom: 1px solid var(--qc-danger-border);
      color: var(--qc-danger-text);
      font-size: 12px;
    }

    .qc-error-bar[data-visible="true"] {
      display: flex;
    }

    .qc-error-text {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .qc-error-clear {
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: underline;
      padding: 2px 4px;
      flex-shrink: 0;
    }

    .qc-attachments {
      display: none;
      flex-wrap: wrap;
      gap: 6px;
      padding: 10px 14px 2px;
    }

    .qc-attachments[data-visible="true"] {
      display: flex;
    }

    .qc-attachment-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 210px;
      height: 30px;
      padding: 2px 6px 2px 4px;
      border-radius: 999px;
      background: var(--qc-surface);
      border: 1px solid var(--qc-border);
      font-size: 11.5px;
      color: var(--qc-text-secondary);
    }

    .qc-attachment-thumb {
      width: 22px;
      height: 22px;
      border-radius: 999px;
      object-fit: cover;
      flex-shrink: 0;
      background: var(--qc-accent-soft);
    }

    .qc-attachment-icon {
      width: 22px;
      height: 22px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 8.5px;
      font-weight: 700;
      background: var(--qc-accent-soft);
      color: var(--qc-text-secondary);
      flex-shrink: 0;
      text-transform: uppercase;
    }

    .qc-attachment-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--qc-text);
      font-weight: 500;
    }

    .qc-attachment-size {
      flex-shrink: 0;
      font-size: 10.5px;
      color: var(--qc-text-muted);
    }

    .qc-attachment-remove {
      width: 18px;
      height: 18px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: var(--qc-text-muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      flex-shrink: 0;
    }

    .qc-attachment-remove:hover {
      background: var(--qc-surface-hover);
      color: var(--qc-text);
    }

    .qc-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 9px 10px 9px 9px;
      min-height: 54px;
    }

    .qc-card[data-multiline="true"] .qc-bar {
      align-items: flex-end;
    }

    .qc-target-trigger {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      padding: 0;
      border-radius: 999px;
      border: 1px solid transparent;
      background: var(--qc-surface);
      color: var(--qc-text);
      font: inherit;
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 110ms ease, border-color 110ms ease;
    }

    .qc-target-trigger:hover,
    .qc-target-trigger[aria-expanded="true"] {
      background: var(--qc-surface-hover);
      border-color: var(--qc-border);
    }

    .qc-target-trigger:focus-visible {
      outline: 2px solid var(--qc-border-strong);
      outline-offset: 1px;
    }

    .qc-avatar {
      width: 32px;
      height: 32px;
      border-radius: 999px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      font-weight: 600;
      background: var(--qc-accent-soft);
      color: var(--qc-text);
      overflow: hidden;
    }

    .qc-avatar img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .qc-textarea {
      flex: 1;
      min-width: 0;
      height: 36px;
      min-height: 36px;
      max-height: 156px;
      border: 0;
      padding: 6px 2px;
      margin: 0;
      resize: none;
      overflow-y: hidden;
      background: transparent;
      color: var(--qc-text);
      font: inherit;
      font-size: 14.5px;
      line-height: 24px;
      outline: none;
    }

    .qc-textarea::placeholder {
      color: var(--qc-text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .qc-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      height: 36px;
    }

    .qc-mode-switch {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 999px;
      background: var(--qc-surface);
      border: 1px solid var(--qc-border);
      gap: 1px;
      flex-shrink: 0;
    }

    .qc-mode-btn {
      border: 0;
      background: transparent;
      color: var(--qc-text-secondary);
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      height: 26px;
      padding: 0 9px;
      border-radius: 999px;
      cursor: pointer;
      transition: background-color 110ms ease, color 110ms ease;
    }

    .qc-mode-btn[aria-pressed="true"] {
      background: var(--qc-pill-active-bg);
      color: var(--qc-text);
      box-shadow: var(--qc-pill-active-shadow);
    }

    .qc-circle-btn {
      width: 34px;
      height: 34px;
      border: 1px solid var(--qc-border);
      border-radius: 999px;
      background: var(--qc-surface);
      color: var(--qc-text-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      padding: 0;
      transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
    }

    .qc-circle-btn:hover {
      background: var(--qc-surface-hover);
      color: var(--qc-text);
      border-color: var(--qc-border-strong);
    }

    .qc-error-actions {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .qc-error-action {
      border: 1px solid var(--qc-danger-border);
      border-radius: 999px;
      background: var(--qc-bg);
      color: var(--qc-danger-text);
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 9px;
      cursor: pointer;
    }

    .qc-error-action:hover {
      opacity: 0.88;
    }

    .qc-error-action[hidden],
    .qc-error-clear[hidden] {
      display: none;
    }

    .qc-circle-btn[aria-pressed="true"] {
      background: rgba(16, 185, 129, 0.14);
      border-color: rgba(16, 185, 129, 0.48);
      color: #059669;
    }

    html[data-theme="dark"] .qc-circle-btn[aria-pressed="true"] {
      background: rgba(52, 211, 153, 0.16);
      border-color: rgba(52, 211, 153, 0.45);
      color: #34d399;
    }

    .qc-circle-btn:focus-visible,
    .qc-send-btn:focus-visible {
      outline: 2px solid var(--qc-border-strong);
      outline-offset: 1px;
    }

    .qc-send-btn {
      width: 34px;
      height: 34px;
      border-radius: 999px;
      border: 0;
      background: var(--qc-accent);
      color: var(--qc-accent-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      padding: 0;
      transition: opacity 110ms ease;
    }

    .qc-send-btn:disabled {
      opacity: 0.24;
      cursor: not-allowed;
    }

    .qc-send-btn:not(:disabled):hover {
      opacity: 0.88;
    }

    .qc-picker {
      display: none;
      flex-direction: column;
      margin-top: 8px;
      width: 248px;
      max-height: 316px;
      border-radius: 18px;
      background: var(--qc-bg);
      border: 1px solid var(--qc-border);
      box-shadow: var(--qc-shadow), var(--qc-inner-highlight);
      backdrop-filter: blur(24px);
      overflow: hidden;
    }

    .qc-picker[data-open="true"] {
      display: flex;
    }

    .qc-picker-list {
      overflow-y: auto;
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      outline: none;
    }

    .qc-picker-list::-webkit-scrollbar {
      width: 5px;
    }

    .qc-picker-list::-webkit-scrollbar-thumb {
      background: var(--qc-border-strong);
      border-radius: 999px;
    }

    .qc-picker-item {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 7px 10px;
      border: 0;
      border-radius: 11px;
      background: transparent;
      color: var(--qc-text);
      font: inherit;
      font-size: 13.5px;
      text-align: left;
      cursor: pointer;
      transition: background-color 90ms ease;
    }

    .qc-picker-item .qc-avatar {
      width: 24px;
      height: 24px;
      font-size: 11px;
    }

    .qc-picker-item:hover,
    .qc-picker-item[data-active="true"] {
      background: var(--qc-surface);
    }

    .qc-picker-item-title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
      font-size: 13.5px;
    }

    .qc-picker-check {
      flex-shrink: 0;
      width: 15px;
      height: 15px;
      color: var(--qc-text);
      opacity: 0;
    }

    .qc-picker-item[aria-selected="true"] .qc-picker-check {
      opacity: 1;
    }

    .qc-picker-empty {
      padding: 14px 10px;
      font-size: 12px;
      color: var(--qc-text-muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="qc-shell" id="qc-shell">
    <main class="qc-card" id="qc-card" data-dragging="false" data-expanded="false" data-multiline="false">
      <div class="qc-drop-overlay" id="qc-drop-overlay"></div>
      <div class="qc-error-bar" id="qc-error-bar" data-visible="false" role="alert">
        <span class="qc-error-text" id="qc-error-text"></span>
        <div class="qc-error-actions">
          <button type="button" class="qc-error-action" id="qc-error-action" hidden></button>
          <button type="button" class="qc-error-clear" id="qc-error-secondary-action" hidden></button>
          <button type="button" class="qc-error-clear" id="qc-error-clear"></button>
        </div>
      </div>
      <div class="qc-attachments" id="qc-attachments" data-visible="false"></div>
      <section class="qc-bar">
        <button type="button" class="qc-target-trigger" id="qc-target-trigger" aria-expanded="false">
          <span class="qc-avatar" id="qc-target-avatar"></span>
        </button>
        <textarea class="qc-textarea" id="qc-textarea" rows="1"></textarea>
        <div class="qc-actions">
          <div class="qc-mode-switch" id="qc-mode-switch" role="group" hidden>
            <button type="button" class="qc-mode-btn" id="qc-mode-dm" aria-pressed="true"></button>
            <button type="button" class="qc-mode-btn" id="qc-mode-task" aria-pressed="false"></button>
          </div>
          <button type="button" class="qc-circle-btn" id="qc-snap-btn">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.75 5.5V3.75a1 1 0 011-1H5.5M10.5 2.75h1.75a1 1 0 011 1V5.5M13.25 10.5v1.75a1 1 0 01-1 1H10.5M5.5 13.25H3.75a1 1 0 01-1-1V10.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.4" />
            </svg>
          </button>
          <button type="button" class="qc-circle-btn" id="qc-attach-btn">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" />
            </svg>
          </button>
          <button type="button" class="qc-send-btn" id="qc-send-btn" disabled>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 12.25V3.75M4.25 7.5L8 3.75l3.75 3.75" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>
      </section>
    </main>
    <section class="qc-picker" id="qc-picker" data-open="false">
      <div class="qc-picker-list" id="qc-picker-list" role="listbox" tabindex="-1"></div>
    </section>
  </div>
</body>
</html>`;
}
