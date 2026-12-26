import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type { SnapOverlayStrings } from "./snapPickerProtocol.ts";

export function buildSnapOverlayStrings(platform?: NodeJS.Platform): SnapOverlayStrings {
  return {
    ...(platform === "darwin" ? { openSystemSettings: m(msg("Open System Settings")) } : {}),
    hintHover: m(msg("Hover any element or window, click to select")),
    hintWheel: m(msg("Scroll to change depth")),
    hintDrag: m(msg("Drag to crop")),
    hintCancel: m(msg("Esc to cancel")),
    axHintWindowOnly: m(msg("Window snap · Grant Accessibility to snap controls")),
    customRegionLabel: m(msg("Selected area")),
  };
}

export function buildQuickComposerSnapOverlayHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Snap Picker</title>
  <style>
    :root {
      color-scheme: light;
      --snap-accent: #0d9488;
      --snap-fill: rgba(20, 184, 166, 0.14);
      --snap-badge-bg: rgba(255, 255, 255, 0.96);
      --snap-badge-border: rgba(24, 24, 27, 0.1);
      --snap-badge-text: #18181b;
      --snap-badge-sub: #71717a;
      --snap-badge-shadow: 0 8px 24px rgba(0, 0, 0, 0.14), 0 1px 4px rgba(0, 0, 0, 0.08);
      --snap-hint-bg: rgba(13, 148, 136, 0.92);
      --snap-hint-text: #ffffff;
    }

    html[data-theme="dark"] {
      color-scheme: dark;
      --snap-accent: #2dd4bf;
      --snap-fill: rgba(45, 212, 191, 0.16);
      --snap-badge-bg: rgba(28, 28, 31, 0.95);
      --snap-badge-border: rgba(255, 255, 255, 0.12);
      --snap-badge-text: #f4f4f5;
      --snap-badge-sub: #a1a1aa;
      --snap-badge-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 2px 6px rgba(0, 0, 0, 0.25);
      --snap-hint-bg: rgba(15, 118, 110, 0.94);
      --snap-hint-text: #f0fdfa;
    }

    * {
      box-sizing: border-box;
      user-select: none;
      -webkit-user-select: none;
    }

    html,
    body {
      margin: 0;
      padding: 0;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background: transparent;
      cursor: crosshair;
      font-family: "Geist Variable", "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Text",
        "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    .snap-stage {
      position: fixed;
      inset: 0;
      pointer-events: auto;
    }

    .snap-box {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      border: 1.5px solid var(--snap-accent);
      background: var(--snap-fill);
      border-radius: 6px;
      will-change: transform, width, height;
      opacity: 0;
      transition: opacity 70ms ease;
    }

    .snap-box[data-visible="true"] {
      opacity: 1;
    }

    .snap-box[data-dragging="true"] {
      border-style: dashed;
      border-radius: 4px;
    }

    .snap-badge {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 10;
      pointer-events: none;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      max-width: 360px;
      height: 32px;
      padding: 0 12px 0 7px;
      border-radius: 999px;
      background: var(--snap-badge-bg);
      border: 1px solid var(--snap-badge-border);
      box-shadow: var(--snap-badge-shadow);
      backdrop-filter: blur(18px);
      will-change: transform;
      opacity: 0;
      transition: opacity 70ms ease;
    }

    .snap-badge[data-visible="true"] {
      opacity: 1;
    }

    .snap-badge-icon {
      width: 18px;
      height: 18px;
      border-radius: 5px;
      object-fit: contain;
      flex-shrink: 0;
      display: none;
    }

    .snap-badge-icon[data-visible="true"] {
      display: block;
    }

    .snap-badge-app {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--snap-badge-text);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .snap-badge-label {
      font-size: 12.5px;
      font-weight: 400;
      color: var(--snap-badge-sub);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }

    .snap-badge-depth {
      font-size: 10.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--snap-accent);
      background: var(--snap-fill);
      padding: 1px 6px;
      border-radius: 999px;
      flex-shrink: 0;
      display: none;
    }

    .snap-badge-depth[data-visible="true"] {
      display: inline-flex;
    }

    .snap-hint {
      position: fixed;
      left: 50%;
      bottom: 28px;
      transform: translateX(-50%);
      z-index: 20;
      pointer-events: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 14px;
      border-radius: 999px;
      background: var(--snap-hint-bg);
      color: var(--snap-hint-text);
      font-size: 12.5px;
      font-weight: 500;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
      backdrop-filter: blur(14px);
      white-space: nowrap;
      opacity: 0.96;
    }
    #snap-settings {
      pointer-events: auto;
      cursor: pointer;
      font: inherit;
      color: inherit;
      border: 0;
      background: transparent;
      padding: 0 3px;
      text-decoration: underline;
      text-underline-offset: 3px;
    }
  </style>
</head>
<body>
  <div class="snap-stage" id="snap-stage">
    <div class="snap-box" id="snap-box" data-visible="false" data-dragging="false"></div>
    <div class="snap-badge" id="snap-badge" data-visible="false">
      <img class="snap-badge-icon" id="snap-badge-icon" alt="" data-visible="false" />
      <span class="snap-badge-app" id="snap-badge-app"></span>
      <span class="snap-badge-label" id="snap-badge-label"></span>
      <span class="snap-badge-depth" id="snap-badge-depth" data-visible="false"></span>
    </div>
  </div>
  <div class="snap-hint"><span id="snap-hint"></span><button id="snap-settings" hidden></button></div>
</body>
</html>`;
}
