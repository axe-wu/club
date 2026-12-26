// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Desktop main-process snap picker owns a native worker child process and screen capture.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SnapShotSource,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type QuickComposerAttachmentInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import type * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL,
  QUICK_COMPOSER_SNAP_CANCEL_CHANNEL,
  QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL,
  QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL,
  QUICK_COMPOSER_SNAP_HOVER_CHANNEL,
  QUICK_COMPOSER_SNAP_PROBE_CHANNEL,
} from "../ipc/channels.ts";
import {
  buildQuickComposerSnapOverlayHtml,
  buildSnapOverlayStrings,
} from "./quickComposerSnapOverlayHtml.ts";
import type { SnapWorkerRequest, SnapWorkerResponse } from "./QuickComposerSnapWorker.ts";
import {
  buildSnapHierarchy,
  intersectRect,
  rectContainsPoint,
  sanitizeSnapFileName,
  type RawSnapElement,
  type SnapOverlayExternalHoverUpdate,
  type SnapOverlayHoverUpdate,
  type SnapOverlaySelection,
  type SnapOverlaySnapshot,
  type SnapRect,
} from "./snapPickerProtocol.ts";

const WORKER_PROBE_TIMEOUT_MS = 180;
const UIA_RESTART_COOLDOWN_MS = 2_000;
const CURSOR_POLL_INTERVAL_MS = 16;
const CAPTURE_SETTLE_MS = 45;
const MAC_SCREENCAPTURE_BIN = "/usr/sbin/screencapture";
const CAPTURE_TIMEOUT_MS = 10_000;

export type SnapCaptureResult =
  | { readonly status: "captured"; readonly attachment: QuickComposerAttachmentInput }
  | { readonly status: "cancelled" }
  | { readonly status: "permission-denied" }
  | { readonly status: "failed" };

type CapturePngOutcome =
  | { readonly ok: true; readonly png: Buffer; readonly source?: SnapShotSource }
  | { readonly ok: false; readonly reason: "permission-denied" | "failed" };

const isSnapShotSource = Schema.is(SnapShotSource);
const SnapProbePointSchema = Schema.Struct({
  x: Schema.Number.check(Schema.isFinite()),
  y: Schema.Number.check(Schema.isFinite()),
});

const SnapSelectionSchema = Schema.Struct({
  bounds: Schema.Struct({
    x: Schema.Number.check(Schema.isFinite()),
    y: Schema.Number.check(Schema.isFinite()),
    width: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
    height: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  }),
  appName: Schema.String,
  label: Schema.String,
  windowId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  elementWindowId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

const decodeProbePoint = Schema.decodeUnknownOption(SnapProbePointSchema);
const decodeSelection = Schema.decodeUnknownOption(SnapSelectionSchema);

function parseWindowNumberFromMediaSourceId(mediaSourceId: string): number | null {
  const match = /^window:(\d+):/.exec(mediaSourceId);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function getOwnWindowNativeId(
  window: Electron.BrowserWindow,
  platform: NodeJS.Platform,
): number | null {
  if (window.isDestroyed()) return null;
  if (platform === "darwin") {
    return parseWindowNumberFromMediaSourceId(window.getMediaSourceId());
  }
  if (platform === "win32") {
    try {
      const handle = window.getNativeWindowHandle();
      if (handle.length === 8) return Number(handle.readBigUInt64LE(0));
      if (handle.length === 4) return handle.readUInt32LE(0);
    } catch {
      return null;
    }
  }
  return null;
}

export async function probeOwnElectronWindowDom(
  window: Electron.BrowserWindow,
  screenX: number,
  screenY: number,
): Promise<ReadonlyArray<RawSnapElement>> {
  if (window.isDestroyed()) return [];
  const contentBounds = window.getContentBounds();
  const zoomFactor = window.webContents.getZoomFactor() || 1;
  const localX = (screenX - contentBounds.x) / zoomFactor;
  const localY = (screenY - contentBounds.y) / zoomFactor;
  if (
    localX < 0 ||
    localY < 0 ||
    localX >= contentBounds.width / zoomFactor ||
    localY >= contentBounds.height / zoomFactor
  ) {
    return [];
  }
  const fallbackViewportW = contentBounds.width / zoomFactor;
  const fallbackViewportH = contentBounds.height / zoomFactor;
  const script = `(() => {
    const el = document.elementFromPoint(${Number(localX.toFixed(2))}, ${Number(localY.toFixed(2))});
    if (!el) return [];
    const NOISE_TAGS = new Set(["span","b","strong","i","em","u","small","code","mark","sub","sup","svg","path","g","circle","rect","line","polyline","polygon","br"]);
    const INTERACTIVE_TAGS = new Set(["button","a","input","textarea","select","summary"]);
    const INTERACTIVE_ROLES = new Set(["button","tab","link","menuitem","option","switch","checkbox","radio","textbox","combobox","listitem","article","dialog","navigation","complementary","main","region"]);
    const SCROLL_OR_HIDDEN = new Set(["hidden","auto","scroll"]);
    const isActiveCssProp = (value) => Boolean(value && value !== "none");
    const intersectBox = (a, b) => {
      if (!a || !b) return null;
      const left = Math.max(a.left, b.left);
      const top = Math.max(a.top, b.top);
      const right = Math.min(a.right, b.right);
      const bottom = Math.min(a.bottom, b.bottom);
      return right > left && bottom > top ? { left, top, right, bottom } : null;
    };

    const chain = [];
    let walk = el;
    for (let depth = 0; depth < 64 && walk && walk !== document.documentElement; depth += 1) {
      chain.push(walk);
      walk = walk.parentElement;
    }

    const hasAnyContain = (containVal, contentVisVal) => {
      const c = (containVal || "").trim().toLowerCase();
      const cv = (contentVisVal || "").trim().toLowerCase();
      return (Boolean(c) && c !== "none") || cv === "auto" || cv === "hidden";
    };
    const mulMat = (m1, m2) => [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
    ];
    const parseAngleRad = (raw) => {
      const match = /^(-?\\d+(?:\\.\\d+)?|-?\\.\\d+)(deg|rad|grad|turn)?$/i.exec((raw || "").trim());
      if (!match) return 0;
      const num = Number(match[1]);
      const unit = (match[2] || "deg").toLowerCase();
      if (unit === "rad") return num;
      if (unit === "turn") return num * Math.PI * 2;
      if (unit === "grad") return (num * Math.PI) / 200;
      return (num * Math.PI) / 180;
    };
    const rotMat = (rad) => {
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return [cos, sin, -sin, cos];
    };
    const parseElementLinearMatrix = (st) => {
      let mat = [1, 0, 0, 1];
      const cssZoom = parseFloat(st?.zoom || "");
      if (Number.isFinite(cssZoom) && cssZoom > 0 && cssZoom !== 1) {
        mat = mulMat(mat, [cssZoom, 0, 0, cssZoom]);
      }
      const rotRaw = (st?.rotate || "").trim();
      if (rotRaw && rotRaw !== "none") {
        const parts = rotRaw.split(/\\s+/);
        if (parts.length === 1) {
          mat = mulMat(mat, rotMat(parseAngleRad(parts[0])));
        } else if (parts.length === 2 && parts[0].toLowerCase() === "z") {
          mat = mulMat(mat, rotMat(parseAngleRad(parts[1])));
        } else if (parts.length === 4) {
          const ax = Number(parts[0]);
          const ay = Number(parts[1]);
          const az = Number(parts[2]);
          if (ax === 0 && ay === 0 && az !== 0) {
            mat = mulMat(mat, rotMat((az < 0 ? -1 : 1) * parseAngleRad(parts[3])));
          }
        }
      }
      const scaleRaw = (st?.scale || "").trim();
      if (scaleRaw && scaleRaw !== "none") {
        const parts = scaleRaw.split(/\\s+/).map((v) => {
          const trimmed = v.trim();
          return trimmed.endsWith("%") ? Number(trimmed.slice(0, -1)) / 100 : Number(trimmed);
        });
        if (Number.isFinite(parts[0])) {
          const sx = parts[0];
          const sy = parts.length >= 2 && Number.isFinite(parts[1]) ? parts[1] : sx;
          mat = mulMat(mat, [sx, 0, 0, sy]);
        }
      }
      const tfRaw = (st?.transform || "").trim();
      if (tfRaw && tfRaw !== "none") {
        const fnRegex = /([a-zA-Z0-9]+)\\(([^)]*)\\)/g;
        let match;
        while ((match = fnRegex.exec(tfRaw)) !== null) {
          const fn = match[1].toLowerCase();
          const args = match[2].split(",").map((s) => s.trim());
          if (fn === "matrix" && args.length >= 4) {
            const nums = args.slice(0, 4).map(Number);
            if (nums.every(Number.isFinite)) mat = mulMat(mat, nums);
          } else if (fn === "matrix3d" && args.length >= 6) {
            const nums = [Number(args[0]), Number(args[1]), Number(args[4]), Number(args[5])];
            if (nums.every(Number.isFinite)) mat = mulMat(mat, nums);
          } else if (fn === "scale" && args.length >= 1) {
            const sx = Number(args[0]);
            const sy = args.length >= 2 ? Number(args[1]) : sx;
            if (Number.isFinite(sx) && Number.isFinite(sy)) mat = mulMat(mat, [sx, 0, 0, sy]);
          } else if (fn === "scalex" && args.length >= 1) {
            const sx = Number(args[0]);
            if (Number.isFinite(sx)) mat = mulMat(mat, [sx, 0, 0, 1]);
          } else if (fn === "scaley" && args.length >= 1) {
            const sy = Number(args[0]);
            if (Number.isFinite(sy)) mat = mulMat(mat, [1, 0, 0, sy]);
          } else if ((fn === "rotate" || fn === "rotatez") && args.length >= 1) {
            mat = mulMat(mat, rotMat(parseAngleRad(args[0])));
          } else if (fn === "skew" && args.length >= 1) {
            const tx = Math.tan(parseAngleRad(args[0]));
            const ty = args.length >= 2 ? Math.tan(parseAngleRad(args[1])) : 0;
            mat = mulMat(mat, [1, ty, tx, 1]);
          } else if (fn === "skewx" && args.length >= 1) {
            mat = mulMat(mat, [1, 0, Math.tan(parseAngleRad(args[0])), 1]);
          } else if (fn === "skewy" && args.length >= 1) {
            mat = mulMat(mat, [1, Math.tan(parseAngleRad(args[0])), 0, 1]);
          }
        }
      }
      return mat;
    };

    const viewportW = document.documentElement.clientWidth || window.innerWidth || ${fallbackViewportW};
    const viewportH = document.documentElement.clientHeight || window.innerHeight || ${fallbackViewportH};
    const viewportClip = { left: 0, top: 0, right: viewportW, bottom: viewportH };
    const docElStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
    const docElOverflow = docElStyle?.overflow || "";
    const docElOverflowX = docElStyle?.overflowX || "";
    const docElOverflowY = docElStyle?.overflowY || "";
    const docElHasNonVisibleOverflow =
      (Boolean(docElOverflow) && docElOverflow !== "visible") ||
      (Boolean(docElOverflowX) && docElOverflowX !== "visible") ||
      (Boolean(docElOverflowY) && docElOverflowY !== "visible");
    const docElBlocksBodyPropagation =
      docElHasNonVisibleOverflow ||
      hasAnyContain(docElStyle?.contain, docElStyle?.contentVisibility);
    const WILL_CHANGE_FIXED_CB = new Set([
      "transform",
      "translate",
      "rotate",
      "scale",
      "perspective",
      "filter",
      "backdrop-filter",
      "contain",
    ]);

    let flowClip = viewportClip;
    let absClip = viewportClip;
    let fixedClip = viewportClip;
    let cumMatrix = docElStyle ? parseElementLinearMatrix(docElStyle) : [1, 0, 0, 1];
    const visibleBoxes = new Array(chain.length).fill(null);

    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      const style = window.getComputedStyle(node);
      const pos = style.position || "static";
      let effectiveClip = flowClip;
      if (pos === "fixed") {
        effectiveClip = fixedClip;
        flowClip = fixedClip;
        absClip = fixedClip;
      } else if (pos === "absolute") {
        effectiveClip = absClip;
        flowClip = absClip;
      } else if (pos === "relative" || pos === "sticky") {
        absClip = flowClip;
      }

      const rect = node.getBoundingClientRect();
      visibleBoxes[i] =
        style.display === "contents"
          ? null
          : intersectBox({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, effectiveClip);

      if (style.display !== "contents") {
        cumMatrix = mulMat(cumMatrix, parseElementLinearMatrix(style));
        const contain = style.contain || "";
        const contentVis = (style.contentVisibility || "").toLowerCase();
        const hasContentVisContain = contentVis === "auto" || contentVis === "hidden";
        const hasContainPaint =
          /(?:^|\\s)(?:paint|strict|content)(?:\\s|$)/.test(contain) || hasContentVisContain;
        const hasContainLayout =
          /(?:^|\\s)(?:layout|strict|content)(?:\\s|$)/.test(contain) || hasContentVisContain;
        const overflow = style.overflow || "";
        const overflowX = style.overflowX || "";
        const overflowY = style.overflowY || "";
        // Per CSS Overflow L3 §3.2 & CSS Containment L2, body overflow propagates to the viewport
        // unless html has non-visible overflow or either html/body has any containment.
        const bodyOverflowPropagates =
          node === document.body &&
          !docElBlocksBodyPropagation &&
          !hasAnyContain(contain, contentVis);
        // Per CSS Overflow L3, any hidden/auto/scroll axis promotes the other axis from visible to auto;
        // only "clip" can clip a single axis independently.
        const isScrollContainer =
          !bodyOverflowPropagates &&
          (SCROLL_OR_HIDDEN.has(overflow) ||
            SCROLL_OR_HIDDEN.has(overflowX) ||
            SCROLL_OR_HIDDEN.has(overflowY));
        const clipsBoth =
          isScrollContainer || (!bodyOverflowPropagates && overflow === "clip") || hasContainPaint;
        const clipsX = clipsBoth || (!bodyOverflowPropagates && overflowX === "clip");
        const clipsY = clipsBoth || (!bodyOverflowPropagates && overflowY === "clip");

        if (clipsX || clipsY) {
          const borderLeft = parseFloat(style.borderLeftWidth) || 0;
          const borderTop = parseFloat(style.borderTopWidth) || 0;
          const borderRight = parseFloat(style.borderRightWidth) || 0;
          const borderBottom = parseFloat(style.borderBottomWidth) || 0;
          const localW = node.offsetWidth > 0 ? node.offsetWidth : rect.width;
          const localH = node.offsetHeight > 0 ? node.offsetHeight : rect.height;
          const useClientX = node.offsetWidth > 0 && node.clientWidth > 0;
          const useClientY = node.offsetHeight > 0 && node.clientHeight > 0;
          const localPadLeft = useClientX ? node.clientLeft : borderLeft;
          const localPadTop = useClientY ? node.clientTop : borderTop;
          const localPadRight = useClientX ? localPadLeft + node.clientWidth : localW - borderRight;
          const localPadBottom = useClientY ? localPadTop + node.clientHeight : localH - borderBottom;

          let localClipLeft = localPadLeft;
          let localClipTop = localPadTop;
          let localClipRight = localPadRight;
          let localClipBottom = localPadBottom;

          if (!isScrollContainer) {
            const clipMarginRaw = (style.overflowClipMargin || "").trim().toLowerCase();
            if (clipMarginRaw.includes("border-box")) {
              localClipLeft = 0;
              localClipTop = 0;
              localClipRight = localW;
              localClipBottom = localH;
            } else if (clipMarginRaw.includes("content-box")) {
              localClipLeft = localPadLeft + (parseFloat(style.paddingLeft) || 0);
              localClipTop = localPadTop + (parseFloat(style.paddingTop) || 0);
              localClipRight = localPadRight - (parseFloat(style.paddingRight) || 0);
              localClipBottom = localPadBottom - (parseFloat(style.paddingBottom) || 0);
            }
            const marginMatch = /(-?\\d+(?:\\.\\d+)?)px/.exec(clipMarginRaw);
            const marginPx = marginMatch ? Math.max(0, Number(marginMatch[1])) : 0;
            if (marginPx > 0) {
              localClipLeft -= marginPx;
              localClipTop -= marginPx;
              localClipRight += marginPx;
              localClipBottom += marginPx;
            }
          }

          // Map the local border-box and clip-box corners through the cumulative transform so
          // rotations, mirrors (negative scale), and skews orient asymmetric borders accurately.
          const [ma, mb, mc, md] = cumMatrix;
          const mapPt = (lx, ly) => [ma * lx + mc * ly, mb * lx + md * ly];
          const b0 = mapPt(0, 0);
          const b1 = mapPt(localW, 0);
          const b2 = mapPt(localW, localH);
          const b3 = mapPt(0, localH);
          const bMinX = Math.min(b0[0], b1[0], b2[0], b3[0]);
          const bMaxX = Math.max(b0[0], b1[0], b2[0], b3[0]);
          const bMinY = Math.min(b0[1], b1[1], b2[1], b3[1]);
          const bMaxY = Math.max(b0[1], b1[1], b2[1], b3[1]);
          const bW = bMaxX - bMinX;
          const bH = bMaxY - bMinY;
          const fitX = bW > 1e-6 ? rect.width / bW : 1;
          const fitY = bH > 1e-6 ? rect.height / bH : 1;

          const c0 = mapPt(localClipLeft, localClipTop);
          const c1 = mapPt(localClipRight, localClipTop);
          const c2 = mapPt(localClipRight, localClipBottom);
          const c3 = mapPt(localClipLeft, localClipBottom);
          const clipLeft = rect.left + (Math.min(c0[0], c1[0], c2[0], c3[0]) - bMinX) * fitX;
          const clipRight = rect.left + (Math.max(c0[0], c1[0], c2[0], c3[0]) - bMinX) * fitX;
          const clipTop = rect.top + (Math.min(c0[1], c1[1], c2[1], c3[1]) - bMinY) * fitY;
          const clipBottom = rect.top + (Math.max(c0[1], c1[1], c2[1], c3[1]) - bMinY) * fitY;

          let clipViewX = clipsBoth;
          let clipViewY = clipsBoth;
          if (!clipsBoth) {
            const isAxisAligned = Math.abs(mb) < 1e-6 && Math.abs(mc) < 1e-6;
            const isQuarterTurn = Math.abs(ma) < 1e-6 && Math.abs(md) < 1e-6;
            if (isAxisAligned) {
              clipViewX = clipsX;
              clipViewY = clipsY;
            } else if (isQuarterTurn) {
              clipViewX = clipsY;
              clipViewY = clipsX;
            }
          }

          if (clipViewX || clipViewY) {
            const nextClip = {
              left: clipViewX ? clipLeft : -Infinity,
              top: clipViewY ? clipTop : -Infinity,
              right: clipViewX ? clipRight : Infinity,
              bottom: clipViewY ? clipBottom : Infinity,
            };
            flowClip = intersectBox(flowClip, nextClip);
          }
        }

        const willChangeFixedCb = (style.willChange || "")
          .split(",")
          .some((prop) => WILL_CHANGE_FIXED_CB.has(prop.trim().toLowerCase()));
        const createsFixedCb =
          isActiveCssProp(style.transform) ||
          isActiveCssProp(style.translate) ||
          isActiveCssProp(style.rotate) ||
          isActiveCssProp(style.scale) ||
          isActiveCssProp(style.filter) ||
          isActiveCssProp(style.backdropFilter) ||
          isActiveCssProp(style.perspective) ||
          willChangeFixedCb ||
          hasContainPaint ||
          hasContainLayout;
        if (createsFixedCb) {
          fixedClip = flowClip;
          absClip = flowClip;
        } else if (pos === "relative" || pos === "sticky" || pos === "absolute" || pos === "fixed") {
          absClip = flowClip;
        }
      }
    }

    const results = [];
    const maxCandidates = Math.min(14, chain.length);
    for (let depth = 0; depth < maxCandidates; depth += 1) {
      const current = chain[depth];
      const vis = visibleBoxes[depth];
      if (!vis) continue;
      const visWidth = vis.right - vis.left;
      const visHeight = vis.bottom - vis.top;
      const tag = current.tagName.toLowerCase();
      const roleAttr = (current.getAttribute("role") || "").toLowerCase();
      const isInteractive = INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(roleAttr) || current.hasAttribute("data-slot");
      const minW = isInteractive ? 18 : 28;
      const minH = isInteractive ? 18 : 24;
      if (visWidth >= minW && visHeight >= minH && (!NOISE_TAGS.has(tag) || isInteractive)) {
        const screenX = Math.round(${contentBounds.x} + vis.left * ${zoomFactor});
        const screenY = Math.round(${contentBounds.y} + vis.top * ${zoomFactor});
        const screenW = Math.round(${contentBounds.x} + vis.right * ${zoomFactor}) - screenX;
        const screenH = Math.round(${contentBounds.y} + vis.bottom * ${zoomFactor}) - screenY;
        if (screenW <= 0 || screenH <= 0) continue;
        const ariaLabel = current.getAttribute("aria-label") || current.getAttribute("title") || "";
        const role = roleAttr || tag;
        let text = ariaLabel;
        if (!text && (INTERACTIVE_TAGS.has(tag) || role === "button" || role === "tab" || role === "link" || role === "h1" || role === "h2" || role === "h3")) {
          text = (current.textContent || "").trim().slice(0, 64);
        }
        results.push({
          bounds: {
            x: screenX,
            y: screenY,
            width: screenW,
            height: screenH,
          },
          role,
          label: text,
        });
      }
    }
    return results;
  })()`;
  try {
    const raw = (await window.webContents.executeJavaScript(script, true)) as unknown;
    return Array.isArray(raw) ? (raw as ReadonlyArray<RawSnapElement>) : [];
  } catch {
    return [];
  }
}

// Read only the routing metadata of the conversation under the capture centre.
// A navigation during capture invalidates the reference, never the screenshot.
async function readCapturePage(window: Electron.BrowserWindow, rect: Electron.Rectangle) {
  const zoom = window.webContents.getZoomFactor() || 1;
  const x = Math.round((rect.x + rect.width / 2) / zoom);
  const y = Math.round((rect.y + rect.height / 2) / zoom);
  return window.webContents
    .executeJavaScript(`(() => {
    const node = document.elementFromPoint(${x}, ${y})?.closest("[data-chat-canvas][data-chat-workspace-drop-target]");
    if (node && [...document.querySelectorAll("[data-chat-canvas][data-snap-thread]")].some(other => {
      if (other === node) return false;
      const box = other.getBoundingClientRect();
      return box.width && box.height && box.left < ${(rect.x + rect.width) / zoom} && box.right > ${rect.x / zoom}
        && box.top < ${(rect.y + rect.height) / zoom} && box.bottom > ${rect.y / zoom};
    })) return null;
    if (!node) return null;
    const {snapPage:page,snapProject:project,snapEnvironment:environmentId,snapThread:threadId,snapTask} = node.dataset;
    if ((page !== "dm" && page !== "task") || !threadId || !environmentId) return null;
    return JSON.stringify({page,project:project?.trim().slice(0,160)||undefined,environmentId,threadId,
      taskNumber:page === "task" && snapTask ? Number(snapTask) : undefined});
  })()`)
    .catch(() => null);
}

async function captureOwnWindowRegionPng(
  window: Electron.BrowserWindow,
  rect: SnapRect,
): Promise<CapturePngOutcome | null> {
  if (window.isDestroyed() || !window.isVisible()) return null;
  const contentBounds = window.getContentBounds();
  const clipped = intersectRect(rect, contentBounds);
  if (!clipped || clipped.width < 4 || clipped.height < 4) return null;
  try {
    const localX = Math.max(0, Math.round(clipped.x - contentBounds.x));
    const localY = Math.max(0, Math.round(clipped.y - contentBounds.y));
    const maxWidth = Math.max(1, Math.round(contentBounds.width) - localX);
    const maxHeight = Math.max(1, Math.round(contentBounds.height) - localY);
    const localRect: Electron.Rectangle = {
      x: localX,
      y: localY,
      width: Math.min(maxWidth, Math.max(1, Math.round(clipped.width))),
      height: Math.min(maxHeight, Math.max(1, Math.round(clipped.height))),
    };
    const before = await readCapturePage(window, localRect);
    const captured = await window.webContents.capturePage(localRect);
    const after = await readCapturePage(window, localRect);
    if (captured.isEmpty()) return null;
    const png = captured.toPNG();
    if (!png.byteLength) return null;
    const source = {
      kind: "snap-shot",
      capturedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      appName: "Club",
      windowTitle: "",
      club: {
        version: Electron.app.getVersion(),
        region: localRect,
        ...(typeof before === "string" && before === after ? JSON.parse(before) : {}),
      },
    };
    return isSnapShotSource(source) ? { ok: true, png, source } : { ok: true, png };
  } catch {
    return null;
  }
}

async function captureViaDesktopCapturer(rect: SnapRect): Promise<Buffer | null> {
  try {
    const display = Electron.screen.getDisplayMatching(rect);
    const scale = display.scaleFactor || 1;
    const sources = await Electron.desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.max(1, Math.round(display.bounds.width * scale)),
        height: Math.max(1, Math.round(display.bounds.height * scale)),
      },
    });
    const source = sources.find((item) => item.display_id === String(display.id)) ?? sources[0];
    if (!source || source.thumbnail.isEmpty()) return null;
    const thumbSize = source.thumbnail.getSize();
    const scaleX = display.bounds.width > 0 ? thumbSize.width / display.bounds.width : scale;
    const scaleY = display.bounds.height > 0 ? thumbSize.height / display.bounds.height : scale;
    const cropX = Math.max(0, Math.round((rect.x - display.bounds.x) * scaleX));
    const cropY = Math.max(0, Math.round((rect.y - display.bounds.y) * scaleY));
    if (cropX >= thumbSize.width || cropY >= thumbSize.height) return null;
    const cropW = Math.max(1, Math.min(thumbSize.width - cropX, Math.round(rect.width * scaleX)));
    const cropH = Math.max(1, Math.min(thumbSize.height - cropY, Math.round(rect.height * scaleY)));
    if (cropW <= 0 || cropH <= 0) return null;
    const png = source.thumbnail.crop({ x: cropX, y: cropY, width: cropW, height: cropH }).toPNG();
    return png.byteLength > 0 ? png : null;
  } catch {
    return null;
  }
}

async function captureViaMacScreenCaptureCli(
  rect: SnapRect,
  windowId: number | undefined,
): Promise<Buffer> {
  const tmpPath = NodePath.join(NodeOS.tmpdir(), `club-quick-snap-${NodeCrypto.randomUUID()}.png`);
  try {
    const args =
      windowId !== undefined
        ? ["-l", String(windowId), "-o", "-x", "-t", "png", tmpPath]
        : ["-R", `${rect.x},${rect.y},${rect.width},${rect.height}`, "-x", "-t", "png", tmpPath];
    await new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        MAC_SCREENCAPTURE_BIN,
        args,
        { timeout: CAPTURE_TIMEOUT_MS },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
    return await NodeFSP.readFile(tmpPath);
  } finally {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
  }
}

async function captureRegionPng(
  selection: SnapOverlaySelection,
  platform: NodeJS.Platform,
  ownMainWindow: Electron.BrowserWindow | null,
  isOwnWindowTarget: boolean,
): Promise<CapturePngOutcome> {
  const rect: SnapRect = {
    x: Math.round(selection.bounds.x),
    y: Math.round(selection.bounds.y),
    width: Math.max(1, Math.round(selection.bounds.width)),
    height: Math.max(1, Math.round(selection.bounds.height)),
  };

  // Tier 1: Club's own window needs zero OS Screen Recording permission.
  if (isOwnWindowTarget && ownMainWindow) {
    const ownPng = await captureOwnWindowRegionPng(ownMainWindow, rect);
    if (ownPng) return ownPng;
  }

  // On macOS, desktopCapturer succeeds with wallpaper-only pixels when Screen Recording is not granted.
  // Check TCC status upfront so we surface the one-click Re-authorize banner instead of attaching a blank wallpaper.
  if (platform === "darwin") {
    let granted = false;
    try {
      granted = Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
    } catch {
      granted = false;
    }
    if (!granted) {
      return { ok: false, reason: "permission-denied" };
    }
  }

  // Tier 2: In-process ScreenCaptureKit / desktopCapturer avoids external subprocess TCC mismatches on macOS 15+.
  const desktopCapturerPng = await captureViaDesktopCapturer(rect);
  if (desktopCapturerPng) return { ok: true, png: desktopCapturerPng };

  // Tier 3: Fallback to /usr/sbin/screencapture on macOS.
  if (platform === "darwin") {
    try {
      return { ok: true, png: await captureViaMacScreenCaptureCli(rect, selection.windowId) };
    } catch {
      let granted = false;
      try {
        granted = Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
      } catch {
        granted = false;
      }
      return { ok: false, reason: granted ? "failed" : "permission-denied" };
    }
  }

  return { ok: false, reason: "failed" };
}

function buildThumbnailDataUrl(png: Buffer): string | undefined {
  try {
    const image = Electron.nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return undefined;
    const size = image.getSize();
    const maxDim = 96;
    const resized =
      size.width > maxDim || size.height > maxDim
        ? size.width >= size.height
          ? image.resize({ width: maxDim, quality: "good" })
          : image.resize({ height: maxDim, quality: "good" })
        : image;
    return resized.toDataURL();
  } catch {
    return undefined;
  }
}

class SnapWorkerClient {
  readonly #workerPath: string;
  #child: NodeChildProcess.ChildProcess | null = null;
  #ready: Promise<boolean> | null = null;
  #nextId = 0;
  readonly #pending = new Map<
    number,
    {
      readonly resolve: (
        value: Extract<SnapWorkerResponse, { type: "probe-result" }> | null,
      ) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(workerPath: string) {
    this.#workerPath = workerPath;
  }

  private ensureStarted(): Promise<boolean> {
    if (this.#child && !this.#child.killed && this.#ready) {
      return this.#ready;
    }
    try {
      const child = NodeChildProcess.fork(this.#workerPath, [], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3CODE_RESOURCES_PATH: process.resourcesPath ?? "",
        },
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      this.#child = child;
      this.#ready = new Promise<boolean>((resolve) => {
        const readyTimer = setTimeout(() => resolve(false), 1_500);
        readyTimer.unref();
        const onMessage = (raw: unknown) => {
          const response = raw as SnapWorkerResponse | null;
          if (!response || typeof response !== "object") return;
          if (response.type === "ready") {
            clearTimeout(readyTimer);
            resolve(true);
            return;
          }
          if (response.type === "probe-result") {
            const pending = this.#pending.get(response.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.#pending.delete(response.id);
            pending.resolve(response);
          }
        };
        const onExit = () => {
          clearTimeout(readyTimer);
          resolve(false);
          if (this.#child !== child) return;
          this.#child = null;
          this.#ready = null;
          for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.resolve(null);
          }
          this.#pending.clear();
        };
        child.on("message", onMessage);
        child.once("exit", onExit);
        child.once("error", onExit);
      });
      return this.#ready;
    } catch {
      return Promise.resolve(false);
    }
  }

  async refreshWindows(excludeWindowIds: ReadonlyArray<number>): Promise<void> {
    const ok = await this.ensureStarted();
    if (!ok || !this.#child || this.#child.killed) return;
    try {
      this.#child.send({
        type: "refresh-windows",
        excludeWindowIds,
      } satisfies SnapWorkerRequest);
    } catch {
      // Ignore send errors if worker exited.
    }
  }

  async probe(input: {
    readonly x: number;
    readonly y: number;
    readonly excludeWindowIds: ReadonlyArray<number>;
    readonly excludeAxPid?: number;
  }): Promise<Extract<SnapWorkerResponse, { type: "probe-result" }> | null> {
    const ok = await this.ensureStarted();
    if (!ok || !this.#child || this.#child.killed) return null;
    const id = ++this.#nextId;
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve(null);
      }, WORKER_PROBE_TIMEOUT_MS);
      timer.unref();
      this.#pending.set(id, { resolve, timer });
      try {
        this.#child?.send({
          type: "probe",
          id,
          x: input.x,
          y: input.y,
          excludeWindowIds: input.excludeWindowIds,
          ...(input.excludeAxPid !== undefined ? { excludeAxPid: input.excludeAxPid } : {}),
        } satisfies SnapWorkerRequest);
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve(null);
      }
    });
  }

  dispose(): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.#pending.clear();
    if (this.#child && !this.#child.killed) {
      this.#child.kill();
    }
    this.#child = null;
    this.#ready = null;
  }
}

export interface QuickComposerSnapLiveOptions {
  readonly excludeWindowIds: ReadonlyArray<number>;
  readonly isPointOverComposer: (screenX: number, screenY: number) => boolean;
  readonly onCaptureStart: (input: { readonly hideComposer: boolean }) => void;
  readonly onResult: (result: SnapCaptureResult) => void;
  readonly onStateChange?: (active: boolean) => void;
}

export interface QuickComposerSnapSessionController {
  readonly isOpen: () => boolean;
  readonly isWindowFocused: () => boolean;
  readonly startLive: (options: QuickComposerSnapLiveOptions) => Promise<void>;
  readonly stop: () => void;
  readonly dispose: () => void;
}

export function createQuickComposerSnapSession(deps: {
  readonly platform: NodeJS.Platform;
  readonly electronWindow: typeof ElectronWindow.ElectronWindow.Service;
  readonly openAccessibilitySettings?: () => Promise<void>;
  readonly isDark: () => Promise<boolean>;
  readonly getCursorDisplayBounds: () => SnapRect;
  readonly getCursorPoint?: () => { readonly x: number; readonly y: number };
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}): QuickComposerSnapSessionController {
  const workerPath = NodePath.join(__dirname, "quickComposer", "QuickComposerSnapWorker.cjs");
  const preloadPath = NodePath.join(__dirname, "quick-composer-snap-preload.cjs");
  const overlayDataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(buildQuickComposerSnapOverlayHtml())}`;

  const worker = new SnapWorkerClient(workerPath);
  let nextUiaRestartAt = 0;
  const appIconCache = new Map<string, string>();
  let activeOverlay: Electron.BrowserWindow | null = null;
  let detachOverlayIpc: (() => void) | null = null;
  let cursorPollTimer: ReturnType<typeof setInterval> | null = null;
  let activeStateChange: ((active: boolean) => void) | null = null;
  let sessionGeneration = 0;

  const toNativeProbePoint = (x: number, y: number): { readonly x: number; readonly y: number } => {
    if (deps.platform !== "win32") return { x, y };
    try {
      return Electron.screen.dipToScreenPoint({ x: Math.round(x), y: Math.round(y) });
    } catch {
      return { x, y };
    }
  };

  const toDipRect = (rect: SnapRect): SnapRect => {
    if (deps.platform !== "win32") return rect;
    try {
      return Electron.screen.screenToDipRect(
        activeOverlay && !activeOverlay.isDestroyed() ? activeOverlay : null,
        rect,
      );
    } catch {
      return rect;
    }
  };

  const resolveMacBundleIconDataUrl = async (appPath: string): Promise<string | undefined> => {
    if (deps.platform !== "darwin" || !appPath.endsWith(".app")) return undefined;
    try {
      const resourcesDir = NodePath.join(appPath, "Contents", "Resources");
      const infoPlistPath = NodePath.join(appPath, "Contents", "Info.plist");
      const candidates: string[] = [];
      try {
        const plistText = await NodeFSP.readFile(infoPlistPath, "utf8");
        const iconMatch =
          /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText) ??
          /<key>CFBundleIconName<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText);
        if (iconMatch?.[1]) {
          const rawName = iconMatch[1].trim();
          candidates.push(rawName.endsWith(".icns") ? rawName : `${rawName}.icns`);
        }
      } catch {
        // Binary plist or unreadable Info.plist: fall through to directory scan.
      }
      if (candidates.length === 0) {
        const entries = await NodeFSP.readdir(resourcesDir).catch(() => []);
        const firstIcns = entries.find((entry) => entry.endsWith(".icns"));
        if (firstIcns) candidates.push(firstIcns);
      }
      const resolvedResourcesDir = NodePath.resolve(resourcesDir);
      for (const fileName of candidates) {
        const icnsPath = NodePath.resolve(resolvedResourcesDir, fileName);
        if (!icnsPath.startsWith(`${resolvedResourcesDir}${NodePath.sep}`)) continue;
        const tmpPng = NodePath.join(
          NodeOS.tmpdir(),
          `club-snap-icon-${NodeCrypto.randomUUID()}.png`,
        );
        try {
          await new Promise<void>((resolve, reject) => {
            NodeChildProcess.execFile(
              "/usr/bin/sips",
              ["-s", "format", "png", "-Z", "36", icnsPath, "--out", tmpPng],
              { timeout: 1_500 },
              (error) => {
                if (error) reject(error);
                else resolve();
              },
            );
          });
          const png = await NodeFSP.readFile(tmpPng);
          if (png.byteLength > 0) {
            return `data:image/png;base64,${png.toString("base64")}`;
          }
        } catch {
          // Try next candidate or fall back to Electron.app.getFileIcon.
        } finally {
          await NodeFSP.unlink(tmpPng).catch(() => undefined);
        }
      }
    } catch {
      // Fall back to Electron.app.getFileIcon below.
    }
    return undefined;
  };

  const getAppIconDataUrl = async (appPath: string): Promise<string | undefined> => {
    if (!appPath) return undefined;
    const cached = appIconCache.get(appPath);
    if (cached !== undefined) return cached || undefined;
    try {
      const macBundleIcon = await resolveMacBundleIconDataUrl(appPath);
      if (macBundleIcon) {
        appIconCache.set(appPath, macBundleIcon);
        return macBundleIcon;
      }
      const icon = await Electron.app.getFileIcon(appPath, { size: "normal" });
      const dataUrl = icon.isEmpty() ? "" : icon.toDataURL();
      appIconCache.set(appPath, dataUrl);
      return dataUrl || undefined;
    } catch {
      appIconCache.set(appPath, "");
      return undefined;
    }
  };

  const cleanupOverlay = () => {
    if (cursorPollTimer !== null) {
      clearInterval(cursorPollTimer);
      cursorPollTimer = null;
    }
    detachOverlayIpc?.();
    detachOverlayIpc = null;
    const wasActive = activeOverlay !== null;
    if (activeOverlay && !activeOverlay.isDestroyed()) {
      activeOverlay.hide();
      activeOverlay.destroy();
    }
    activeOverlay = null;
    const onStateChange = activeStateChange;
    activeStateChange = null;
    if (wasActive) {
      onStateChange?.(false);
    }
  };

  const stop = () => {
    sessionGeneration += 1;
    cleanupOverlay();
  };

  const startLive = async (options: QuickComposerSnapLiveOptions): Promise<void> => {
    stop();
    const generation = ++sessionGeneration;
    activeStateChange = options.onStateChange ?? null;

    const displayBounds = deps.getCursorDisplayBounds();
    const dark = await deps.isDark();
    if (generation !== sessionGeneration) return;

    const overlay = await deps.runPromise(
      deps.electronWindow.create(
        {
          x: displayBounds.x,
          y: displayBounds.y,
          width: displayBounds.width,
          height: displayBounds.height,
          show: false,
          frame: false,
          transparent: true,
          hasShadow: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          enableLargerThanScreen: true,
          skipTaskbar: true,
          alwaysOnTop: true,
          backgroundColor: "#00000000",
          ...(deps.platform === "darwin" ? { type: "panel" as const } : {}),
          webPreferences: {
            preload: preloadPath,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        },
        { auxiliary: true },
      ),
    );
    if (generation !== sessionGeneration) {
      if (!overlay.isDestroyed()) overlay.destroy();
      return;
    }

    activeOverlay = overlay;
    // Stay strictly below the Quick Composer pill ("screen-saver") while floating above all apps.
    overlay.setAlwaysOnTop(true, deps.platform === "linux" ? "normal" : "pop-up-menu");
    if (deps.platform === "darwin") {
      overlay.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    // Re-apply full display bounds after raising window level so macOS doesn't clamp below the menu bar.
    try {
      overlay.setBounds(displayBounds);
    } catch {
      // Best-effort full-screen alignment.
    }
    overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    overlay.webContents.on("will-navigate", (event) => event.preventDefault());

    const overlayNativeId = getOwnWindowNativeId(overlay, deps.platform);
    const excludeWindowIds = [
      ...options.excludeWindowIds,
      ...(overlayNativeId !== null ? [overlayNativeId] : []),
    ];
    await worker.refreshWindows(excludeWindowIds);
    if (generation !== sessionGeneration || overlay.isDestroyed()) return;

    const isTrustedOverlay = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
      activeOverlay === overlay &&
      !overlay.isDestroyed() &&
      event.sender === overlay.webContents &&
      event.senderFrame === overlay.webContents.mainFrame;

    // Allow-list of window IDs and PIDs actually returned by the probe worker during this session.
    const knownWindows = new Map<number, { pid: number; appName: string }>();
    let lastProbedWindow: { readonly windowId: number; readonly pid: number } | null = null;
    let settlingSelection = false;
    let lastSentOverlayBounds: SnapRect | null = null;

    const getLiveOverlayBounds = (): SnapRect => {
      if (overlay.isDestroyed()) return displayBounds;
      const bounds = overlay.getContentBounds();
      return {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      };
    };

    const pushOverlayBounds = (force = false): SnapRect => {
      const current = getLiveOverlayBounds();
      if (activeOverlay !== overlay || overlay.isDestroyed() || settlingSelection) {
        return current;
      }
      if (
        !force &&
        lastSentOverlayBounds !== null &&
        lastSentOverlayBounds.x === current.x &&
        lastSentOverlayBounds.y === current.y &&
        lastSentOverlayBounds.width === current.width &&
        lastSentOverlayBounds.height === current.height
      ) {
        return current;
      }
      lastSentOverlayBounds = current;
      overlay.webContents.send(QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL, current);
      return current;
    };

    const onOverlayBoundsChanged = () => {
      pushOverlayBounds(false);
    };

    let accessibilityUnavailable = false;
    let restartedWorker = false;
    let retryAt = 0;
    const probeScreenPoint = async (x: number, y: number): Promise<SnapOverlayHoverUpdate> => {
      const nativePoint = toNativeProbePoint(x, y);
      const result = await worker.probe({
        x: nativePoint.x,
        y: nativePoint.y,
        excludeWindowIds,
        excludeAxPid: process.pid,
      });
      if (
        generation !== sessionGeneration ||
        activeOverlay !== overlay ||
        overlay.isDestroyed() ||
        settlingSelection
      ) {
        return { candidates: [], axTrusted: true };
      }
      if (deps.platform === "win32" && result?.uiaHung && performance.now() >= nextUiaRestartAt) {
        nextUiaRestartAt = performance.now() + UIA_RESTART_COOLDOWN_MS;
        worker.dispose();
      }
      if (!result || !result.window) {
        lastProbedWindow = null;
        return {
          candidates: [],
          axTrusted: true,
          ...(accessibilityUnavailable ? { accessibilityUnavailable } : {}),
        };
      }

      knownWindows.set(result.window.windowId, {
        pid: result.window.pid,
        appName: result.window.ownerName,
      });
      lastProbedWindow = { windowId: result.window.windowId, pid: result.window.pid };
      const dipWindow =
        deps.platform === "win32"
          ? { ...result.window, bounds: toDipRect(result.window.bounds) }
          : result.window;

      let elements =
        deps.platform === "win32"
          ? result.elements.map((item) => ({ ...item, bounds: toDipRect(item.bounds) }))
          : result.elements;
      if (result.retry) retryAt = performance.now() + (deps.platform === "win32" ? 140 : 120);
      let axTrusted = result.axTrusted;
      if (deps.platform === "darwin" && result.window.pid !== process.pid) {
        const hostTrusted = Electron.systemPreferences.isTrustedAccessibilityClient(false);
        // A child may retain a stale TCC decision after the host has been granted access.
        if (hostTrusted && !result.axTrusted && !result.targetDenied && !restartedWorker) {
          restartedWorker = true;
          worker.dispose();
          retryAt = performance.now() + 120;
        }
        accessibilityUnavailable = !hostTrusted || !result.axTrusted;
        axTrusted = !accessibilityUnavailable;
        if (!axTrusted) elements = [];
      }

      // For Club's own Electron main window, query DOM directly for 0ms element snapping even without AX permission.
      if (result.window.pid === process.pid) {
        const mainOpt = await deps.runPromise(deps.electronWindow.main);
        if (Option.isSome(mainOpt) && !mainOpt.value.isDestroyed()) {
          elements = await probeOwnElectronWindowDom(mainOpt.value, x, y);
          axTrusted = true;
        }
      }

      const appIconDataUrl = await getAppIconDataUrl(dipWindow.appPath);
      const candidates = buildSnapHierarchy({
        elements,
        window: dipWindow,
        displayBounds,
        ...(appIconDataUrl ? { appIconDataUrl } : {}),
      });
      return {
        candidates,
        axTrusted,
        ...(deps.platform === "darwin" ? { accessibilityUnavailable } : {}),
      };
    };

    const onGetInit = (event: Electron.IpcMainInvokeEvent): Promise<SnapOverlaySnapshot> => {
      if (!isTrustedOverlay(event)) {
        return Promise.reject(new Error("Unauthorized snap overlay IPC sender."));
      }
      const overlayBounds = getLiveOverlayBounds();
      const initialCursor = deps.getCursorPoint?.();
      const shouldInitialProbe =
        initialCursor !== undefined &&
        !options.isPointOverComposer(initialCursor.x, initialCursor.y);
      return Promise.resolve({
        displayBounds,
        overlayBounds,
        ...(shouldInitialProbe && initialCursor ? { initialCursor } : {}),
        dark,
        recheckClick: deps.platform === "darwin" || deps.platform === "win32",
        strings: buildSnapOverlayStrings(deps.platform),
      });
    };

    const onProbe = async (
      event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ): Promise<SnapOverlayHoverUpdate> => {
      if (!isTrustedOverlay(event)) {
        throw new Error("Unauthorized snap overlay IPC sender.");
      }
      const decoded = decodeProbePoint(raw);
      if (Option.isNone(decoded)) {
        return { candidates: [], axTrusted: true, overlayBounds: getLiveOverlayBounds() };
      }
      const { x, y } = decoded.value;
      if (options.isPointOverComposer(x, y)) {
        return { candidates: [], axTrusted: true, overlayBounds: getLiveOverlayBounds() };
      }
      const result = await probeScreenPoint(x, y);
      return { ...result, overlayBounds: getLiveOverlayBounds() };
    };

    const onConfirm = (event: Electron.IpcMainEvent, raw: unknown) => {
      if (!isTrustedOverlay(event) || settlingSelection) return;
      const decoded = decodeSelection(raw);
      if (Option.isNone(decoded)) {
        cleanupOverlay();
        options.onResult({ status: "cancelled" });
        return;
      }
      const clippedBounds = intersectRect(decoded.value.bounds, displayBounds);
      if (!clippedBounds || clippedBounds.width < 8 || clippedBounds.height < 8) {
        cleanupOverlay();
        options.onResult({ status: "cancelled" });
        return;
      }
      const authorizedWindowId =
        decoded.value.windowId !== undefined && knownWindows.has(decoded.value.windowId)
          ? decoded.value.windowId
          : undefined;
      const selection: SnapOverlaySelection = {
        bounds: clippedBounds,
        appName: decoded.value.appName,
        label: decoded.value.label,
        ...(authorizedWindowId !== undefined ? { windowId: authorizedWindowId } : {}),
      };
      // Element ownership must never cause screencapture -l to grab the entire window.
      const ownerId = authorizedWindowId ?? decoded.value.elementWindowId;
      const owner = ownerId === undefined ? undefined : knownWindows.get(ownerId);
      const selectionPid = ownerId === undefined ? lastProbedWindow?.pid : owner?.pid;
      settlingSelection = true;
      // Lock blur-hide synchronously before closing the overlay so the 45ms blur timer never hides the pill mid-capture.
      options.onCaptureStart({ hideComposer: false });
      cleanupOverlay();

      void (async () => {
        try {
          const mainOpt = await deps.runPromise(deps.electronWindow.main);
          const ownMainWindow =
            Option.isSome(mainOpt) && !mainOpt.value.isDestroyed() ? mainOpt.value : null;
          const isOwnWindowTarget = (() => {
            if (selectionPid !== process.pid || !ownMainWindow || !ownMainWindow.isVisible()) {
              return false;
            }
            const cb = ownMainWindow.getContentBounds();
            const tol = 4;
            return (
              selection.bounds.x >= cb.x - tol &&
              selection.bounds.y >= cb.y - tol &&
              selection.bounds.x + selection.bounds.width <= cb.x + cb.width + tol &&
              selection.bounds.y + selection.bounds.height <= cb.y + cb.height + tol
            );
          })();

          if (!isOwnWindowTarget) {
            options.onCaptureStart({ hideComposer: true });
            // Wait one compositor frame so the floating windows are gone before capturing pixels.
            await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
          }

          const outcome = await captureRegionPng(
            selection,
            deps.platform,
            ownMainWindow,
            isOwnWindowTarget,
          );
          if (!outcome.ok) {
            options.onResult({ status: outcome.reason });
            return;
          }
          const png = outcome.png;
          if (png.byteLength === 0 || png.byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
            options.onResult({ status: "failed" });
            return;
          }
          const previewDataUrl = buildThumbnailDataUrl(png);
          const appName = owner?.appName.trim().slice(0, 255);
          const source =
            outcome.source ??
            (!isOwnWindowTarget && appName
              ? {
                  kind: "snap-shot" as const,
                  capturedAt: DateTime.formatIso(DateTime.nowUnsafe()),
                  appName,
                  windowTitle: "",
                }
              : undefined);
          options.onResult({
            status: "captured",
            attachment: {
              id: `snap-${NodeCrypto.randomUUID()}`,
              name: sanitizeSnapFileName(source?.appName ?? "", "snap"),
              ...(source ? { source } : {}),
              mimeType: "image/png",
              sizeBytes: png.byteLength,
              kind: "image",
              dataBase64: png.toString("base64"),
              ...(previewDataUrl ? { previewDataUrl } : {}),
            },
          });
        } catch {
          options.onResult({ status: "failed" });
        }
      })();
    };

    const onCancel = (event: Electron.IpcMainEvent, action?: unknown) => {
      if (!isTrustedOverlay(event) || settlingSelection) return;
      cleanupOverlay();
      options.onResult({ status: "cancelled" });
      if (action === "open-accessibility" && accessibilityUnavailable) {
        void deps.openAccessibilitySettings?.().catch(() => undefined);
      }
    };

    Electron.ipcMain.removeHandler(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL);
    Electron.ipcMain.handle(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL, onGetInit);
    Electron.ipcMain.removeHandler(QUICK_COMPOSER_SNAP_PROBE_CHANNEL);
    Electron.ipcMain.handle(QUICK_COMPOSER_SNAP_PROBE_CHANNEL, onProbe);
    Electron.ipcMain.on(QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL, onConfirm);
    Electron.ipcMain.on(QUICK_COMPOSER_SNAP_CANCEL_CHANNEL, onCancel);
    detachOverlayIpc = () => {
      if (!overlay.isDestroyed()) {
        overlay.removeListener("move", onOverlayBoundsChanged);
        overlay.removeListener("resize", onOverlayBoundsChanged);
      }
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_SNAP_PROBE_CHANNEL);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL, onConfirm);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_SNAP_CANCEL_CHANNEL, onCancel);
    };

    overlay.once("closed", () => {
      if (activeOverlay === overlay) {
        cleanupOverlay();
      }
    });

    // Main-process 60fps cursor tracking so hovering snaps smoothly even while the Quick Composer pill keeps keyboard focus.
    let lastPolledX = Number.NaN;
    let lastPolledY = Number.NaN;
    let pollInFlight = false;
    const pollCursor = () => {
      if (
        pollInFlight ||
        settlingSelection ||
        activeOverlay !== overlay ||
        overlay.isDestroyed() ||
        !deps.getCursorPoint
      ) {
        return;
      }
      const pt = deps.getCursorPoint();
      if (pt.x === lastPolledX && pt.y === lastPolledY && (!retryAt || performance.now() < retryAt))
        return;
      if (retryAt && performance.now() >= retryAt) retryAt = 0;
      lastPolledX = pt.x;
      lastPolledY = pt.y;

      if (
        !rectContainsPoint(displayBounds, pt.x, pt.y) ||
        options.isPointOverComposer(pt.x, pt.y)
      ) {
        const pausedUpdate: SnapOverlayExternalHoverUpdate = {
          candidates: [],
          axTrusted: true,
          screenX: pt.x,
          screenY: pt.y,
          paused: true,
          overlayBounds: getLiveOverlayBounds(),
        };
        overlay.webContents.send(QUICK_COMPOSER_SNAP_HOVER_CHANNEL, pausedUpdate);
        return;
      }

      pollInFlight = true;
      void probeScreenPoint(pt.x, pt.y)
        .then((update) => {
          if (activeOverlay !== overlay || overlay.isDestroyed() || settlingSelection) return;
          const payload: SnapOverlayExternalHoverUpdate = {
            ...update,
            screenX: pt.x,
            screenY: pt.y,
            paused: false,
            overlayBounds: getLiveOverlayBounds(),
          };
          overlay.webContents.send(QUICK_COMPOSER_SNAP_HOVER_CHANNEL, payload);
        })
        .catch(() => undefined)
        .finally(() => {
          pollInFlight = false;
        });
    };

    try {
      await overlay.loadURL(overlayDataUrl);
      if (generation !== sessionGeneration || activeOverlay !== overlay || overlay.isDestroyed()) {
        return;
      }
      overlay.on("move", onOverlayBoundsChanged);
      overlay.on("resize", onOverlayBoundsChanged);
      overlay.showInactive();
      // Re-apply full display bounds after showing so macOS attempts to cover the notch/menu bar strip.
      // Even when AppKit still clamps the panel below the menu bar, pushOverlayBounds(true) publishes
      // the live post-show origin so hover boxes and drag coordinates stay 0px aligned.
      try {
        overlay.setBounds(displayBounds);
      } catch {
        // Best-effort full-screen alignment.
      }
      pushOverlayBounds(true);
      options.onStateChange?.(true);
      cursorPollTimer = setInterval(pollCursor, CURSOR_POLL_INTERVAL_MS);
      cursorPollTimer.unref();
      pollCursor();
    } catch {
      cleanupOverlay();
    }
  };

  return {
    isOpen: () => activeOverlay !== null && !activeOverlay.isDestroyed(),
    isWindowFocused: () =>
      activeOverlay !== null && !activeOverlay.isDestroyed() && activeOverlay.isFocused(),
    startLive,
    stop,
    dispose: () => {
      stop();
      worker.dispose();
    },
  };
}
