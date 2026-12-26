// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Isolated Node worker running native OS hit-testing via ffi-rs off the Electron main thread.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { RawSnapElement, SnapRect, SnapWindowInfo } from "./snapPickerProtocol.ts";
import { rectContainsPoint } from "./snapPickerProtocol.ts";

export type SnapWorkerRequest =
  | {
      readonly type: "refresh-windows";
      readonly excludeWindowIds: ReadonlyArray<number>;
    }
  | {
      readonly type: "probe";
      readonly id: number;
      readonly x: number;
      readonly y: number;
      readonly excludeWindowIds: ReadonlyArray<number>;
      readonly excludeAxPid?: number;
    };

interface SnapProbeResult {
  readonly uiaHung?: boolean;
  readonly retry?: boolean;
  readonly axTrusted: boolean;
  readonly targetDenied?: boolean;
  readonly elements: ReadonlyArray<RawSnapElement>;
}

export type SnapWorkerResponse =
  | { readonly type: "ready" }
  | (SnapProbeResult & {
      readonly type: "probe-result";
      readonly id: number;
      readonly window: SnapWindowInfo | null;
    });

interface NativeSnapBackend {
  readonly refreshWindows: (excludeWindowIds: ReadonlySet<number>) => ReadonlyArray<SnapWindowInfo>;
  readonly probeAtPoint: (input: {
    readonly x: number;
    readonly y: number;
    readonly window: SnapWindowInfo;
    readonly excludeAxPid?: number;
  }) => SnapProbeResult;
  readonly dispose: () => void;
}

function normalizeMacAppPath(execPath: string, ownerName: string): string {
  const bundleMatch = execPath.match(/^(.*?\.app)(?:\/|$)/);
  if (bundleMatch?.[1]) {
    // Chrome/Electron sometimes runs from a temporary code_sign_clone bundle path; prefer /Applications when present.
    if (bundleMatch[1].includes("/code_sign_clone/") && ownerName) {
      const standardApp = `/Applications/${ownerName}.app`;
      if (NodeFS.existsSync(standardApp)) return standardApp;
    }
    return bundleMatch[1];
  }
  if (ownerName) {
    const standardApp = `/Applications/${ownerName}.app`;
    if (NodeFS.existsSync(standardApp)) return standardApp;
  }
  return execPath;
}

async function createMacSnapBackend(): Promise<NativeSnapBackend> {
  const { DataType, load, open } = await import("ffi-rs");
  const APP_SERVICES = "qc-appservices";
  const CF = "qc-cf";
  const CG = "qc-cg";
  const LIBSYSTEM = "qc-libsystem";

  open({
    library: APP_SERVICES,
    path: "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  });
  open({
    library: CF,
    path: "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
  });
  open({
    library: CG,
    path: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
  });
  open({
    library: LIBSYSTEM,
    path: "/usr/lib/libSystem.B.dylib",
  });

  const K_CF_STRING_ENCODING_UTF8 = 0x08000100;
  const K_CF_NUMBER_SINT32 = 3;
  const K_CF_NUMBER_FLOAT64 = 6;
  const K_AX_VALUE_CGPOINT = 1;
  const K_AX_VALUE_CGSIZE = 2;
  const K_CG_WINDOW_LIST_ON_SCREEN_EXCLUDE_DESKTOP = 1 | 16;

  const cfRelease = (ref: bigint) => {
    if (ref === 0n) return;
    load({
      library: CF,
      funcName: "CFRelease",
      retType: DataType.Void,
      paramsType: [DataType.BigInt],
      paramsValue: [ref],
    });
  };

  const makeCfString = (value: string): bigint =>
    load({
      library: CF,
      funcName: "CFStringCreateWithCString",
      retType: DataType.BigInt,
      paramsType: [DataType.BigInt, DataType.String, DataType.U32],
      paramsValue: [0n, value, K_CF_STRING_ENCODING_UTF8],
    }) as bigint;

  const cfStringTypeId = load({
    library: CF,
    funcName: "CFStringGetTypeID",
    retType: DataType.BigInt,
    paramsType: [],
    paramsValue: [],
  }) as bigint;

  const typeId = (ref: bigint) =>
    ref === 0n
      ? 0n
      : (load({
          library: CF,
          funcName: "CFGetTypeID",
          retType: DataType.BigInt,
          paramsType: [DataType.BigInt],
          paramsValue: [ref],
        }) as bigint);
  const readCfString = (ref: bigint): string => {
    if (ref === 0n) return "";
    if (typeId(ref) !== cfStringTypeId) return "";
    const length = Number(
      load({
        library: CF,
        funcName: "CFStringGetLength",
        retType: DataType.I64,
        paramsType: [DataType.BigInt],
        paramsValue: [ref],
      }),
    );
    if (length <= 0) return "";
    const maxSize = Math.min(length * 4 + 1, 8192);
    const buf = Buffer.alloc(maxSize);
    const ok = load({
      library: CF,
      funcName: "CFStringGetCString",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt, DataType.U8Array, DataType.I64, DataType.U32],
      paramsValue: [ref, buf, maxSize, K_CF_STRING_ENCODING_UTF8],
    }) as boolean;
    if (!ok) return "";
    const nul = buf.indexOf(0);
    return buf.subarray(0, nul === -1 ? buf.length : nul).toString("utf8");
  };

  const readCfNumberI32 = (ref: bigint): number => {
    if (ref === 0n) return 0;
    const out = Buffer.alloc(4);
    const ok = load({
      library: CF,
      funcName: "CFNumberGetValue",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt, DataType.I32, DataType.U8Array],
      paramsValue: [ref, K_CF_NUMBER_SINT32, out],
    }) as boolean;
    return ok ? out.readInt32LE(0) : 0;
  };

  const readCfNumberF64 = (ref: bigint): number => {
    if (ref === 0n) return 0;
    const out = Buffer.alloc(8);
    const ok = load({
      library: CF,
      funcName: "CFNumberGetValue",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt, DataType.I32, DataType.U8Array],
      paramsValue: [ref, K_CF_NUMBER_FLOAT64, out],
    }) as boolean;
    return ok ? out.readDoubleLE(0) : 0;
  };

  const dictGet = (dict: bigint, key: bigint): bigint =>
    load({
      library: CF,
      funcName: "CFDictionaryGetValue",
      retType: DataType.BigInt,
      paramsType: [DataType.BigInt, DataType.BigInt],
      paramsValue: [dict, key],
    }) as bigint;

  const keys = {
    pid: makeCfString("kCGWindowOwnerPID"),
    layer: makeCfString("kCGWindowLayer"),
    name: makeCfString("kCGWindowName"),
    owner: makeCfString("kCGWindowOwnerName"),
    num: makeCfString("kCGWindowNumber"),
    bounds: makeCfString("kCGWindowBounds"),
    alpha: makeCfString("kCGWindowAlpha"),
    x: makeCfString("X"),
    y: makeCfString("Y"),
    w: makeCfString("Width"),
    h: makeCfString("Height"),
    axPosition: makeCfString("AXPosition"),
    axSize: makeCfString("AXSize"),
    axRole: makeCfString("AXRole"),
    children: makeCfString("AXChildren"),
    enhanced: makeCfString("AXEnhancedUserInterface"),
    manual: makeCfString("AXManualAccessibility"),
    axParent: makeCfString("AXParent"),
  };

  const activation = new Map<number, "retry" | "done">();
  const pidPathCache = new Map<number, string>();
  const resolvePidAppPath = (pid: number, ownerName: string): string => {
    const cached = pidPathCache.get(pid);
    if (cached !== undefined) return cached;
    const buf = Buffer.alloc(4096);
    const len = load({
      library: LIBSYSTEM,
      funcName: "proc_pidpath",
      retType: DataType.I32,
      paramsType: [DataType.I32, DataType.U8Array, DataType.U32],
      paramsValue: [pid, buf, 4096],
    }) as number;
    const execPath = len > 0 ? buf.subarray(0, len).toString("utf8") : "";
    const resolved = normalizeMacAppPath(execPath, ownerName);
    pidPathCache.set(pid, resolved);
    if (pidPathCache.size > 256) {
      const firstKey = pidPathCache.keys().next().value;
      if (firstKey !== undefined) {
        pidPathCache.delete(firstKey);
        activation.delete(firstKey);
      }
    }
    return resolved;
  };

  const elementType = load({
    library: APP_SERVICES,
    funcName: "AXUIElementGetTypeID",
    retType: DataType.BigInt,
    paramsType: [],
    paramsValue: [],
  }) as bigint;
  const valueType = load({
    library: APP_SERVICES,
    funcName: "AXValueGetTypeID",
    retType: DataType.BigInt,
    paramsType: [],
    paramsValue: [],
  }) as bigint;
  const arrayCount = (array: bigint) =>
    Number(
      load({
        library: CF,
        funcName: "CFArrayGetCount",
        retType: DataType.I64,
        paramsType: [DataType.BigInt],
        paramsValue: [array],
      }),
    );
  const arrayItem = (array: bigint, index: number) =>
    load({
      library: CF,
      funcName: "CFArrayGetValueAtIndex",
      retType: DataType.BigInt,
      paramsType: [DataType.BigInt, DataType.I64],
      paramsValue: [array, index],
    }) as bigint;

  // The worker owns all AX traffic. A timeout on the app alone does not cover its descendants.
  const system = load({
    library: APP_SERVICES,
    funcName: "AXUIElementCreateSystemWide",
    retType: DataType.BigInt,
    paramsType: [],
    paramsValue: [],
  }) as bigint;
  if (system) {
    load({
      library: APP_SERVICES,
      funcName: "AXUIElementSetMessagingTimeout",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.Float],
      paramsValue: [system, 0.025],
    });
    cfRelease(system);
  }

  // NULL callbacks borrow the keys, which outlive both arrays.
  const attributeList = (refs: bigint[]) => {
    const bytes = Buffer.alloc(refs.length * 8);
    // ffi-rs returns signed pointers, including negative tagged CFStrings.
    refs.forEach((ref, i) => bytes.writeBigInt64LE(ref, i * 8));
    return load({
      library: CF,
      funcName: "CFArrayCreate",
      retType: DataType.BigInt,
      paramsType: [DataType.BigInt, DataType.U8Array, DataType.I64, DataType.BigInt],
      paramsValue: [0n, bytes, refs.length, 0n],
    }) as bigint;
  };
  const geometry = [keys.axPosition, keys.axSize, keys.axRole];
  const childAttrs = attributeList(geometry);
  const ancestorAttrs = attributeList([...geometry, keys.axParent]);

  const readAxBounds = (posRef: bigint, sizeRef: bigint): SnapRect | null => {
    // Missing attributes can be CFNull or an AXValue containing an error.
    if (typeId(posRef) !== valueType || typeId(sizeRef) !== valueType) return null;
    const pointBuf = Buffer.alloc(16);
    const sizeBuf = Buffer.alloc(16);
    const okPos = load({
      library: APP_SERVICES,
      funcName: "AXValueGetValue",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt, DataType.I32, DataType.U8Array],
      paramsValue: [posRef, K_AX_VALUE_CGPOINT, pointBuf],
    }) as boolean;
    const okSize = load({
      library: APP_SERVICES,
      funcName: "AXValueGetValue",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt, DataType.I32, DataType.U8Array],
      paramsValue: [sizeRef, K_AX_VALUE_CGSIZE, sizeBuf],
    }) as boolean;
    if (!okPos || !okSize) return null;
    const x = pointBuf.readDoubleLE(0);
    const y = pointBuf.readDoubleLE(8);
    const width = sizeBuf.readDoubleLE(0);
    const height = sizeBuf.readDoubleLE(8);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      return null;
    }
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    };
  };

  // macOS can grant global AX trust while denying a specific target.
  const AX_API_DISABLED = -25211;
  const AX_CANNOT_COMPLETE = -25204;
  const targetDenied = new Error("AX access denied for target");
  const readNode = (element: bigint, withParent: boolean) => {
    const out = Buffer.alloc(8);
    const status = load({
      library: APP_SERVICES,
      funcName: "AXUIElementCopyMultipleAttributeValues",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.BigInt, DataType.U32, DataType.U8Array],
      paramsValue: [element, withParent ? ancestorAttrs : childAttrs, 0, out],
    });
    if (status === AX_API_DISABLED) throw targetDenied;
    if (status !== 0) return null;
    const values = out.readBigUInt64LE();
    if (!values) return null;
    try {
      if (arrayCount(values) < (withParent ? 4 : 3)) return null;
      const bounds = readAxBounds(arrayItem(values, 0), arrayItem(values, 1));
      const role = readCfString(arrayItem(values, 2)).replace(/^AX/, "").toLowerCase() || "element";
      const parent =
        withParent && role !== "window" && role !== "application" ? arrayItem(values, 3) : 0n;
      // The returned array owns each value, including the next parent.
      const next =
        typeId(parent) === elementType
          ? (load({
              library: CF,
              funcName: "CFRetain",
              retType: DataType.BigInt,
              paramsType: [DataType.BigInt],
              paramsValue: [parent],
            }) as bigint)
          : 0n;
      return { bounds, role, next };
    } finally {
      cfRelease(values);
    }
  };

  const containers = new Set([
    "window",
    "group",
    "scrollarea",
    "webarea",
    "list",
    "table",
    "splitgroup",
    "outline",
    "element",
  ]);
  const descend = (
    element: bigint,
    x: number,
    y: number,
    deadline: number,
    depth: number,
    elements: RawSnapElement[],
  ) => {
    if (depth >= 4 || performance.now() >= deadline) return;
    const out = Buffer.alloc(8);
    const status = load({
      library: APP_SERVICES,
      funcName: "AXUIElementCopyAttributeValues",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.BigInt, DataType.I64, DataType.I64, DataType.U8Array],
      paramsValue: [element, keys.children, 0, 16, out],
    });
    if (status === AX_API_DISABLED) throw targetDenied;
    if (status !== 0) return;
    const children = out.readBigUInt64LE();
    if (!children) return;
    try {
      const count = arrayCount(children);
      for (let i = 0; i < count && performance.now() < deadline; i++) {
        const child = arrayItem(children, i);
        if (typeId(child) !== elementType) continue;
        const node = readNode(child, false);
        if (!node?.bounds || !rectContainsPoint(node.bounds, x, y)) continue;
        elements.unshift({ bounds: node.bounds, role: node.role, label: "" });
        if (containers.has(node.role)) descend(child, x, y, deadline, depth + 1, elements);
        break;
      }
    } finally {
      cfRelease(children);
    }
  };

  // kCFBooleanTrue is an exported pointer, not a function or a numeric 1.
  const RTLD_DEFAULT = -2n;
  const trueAddress = load({
    library: LIBSYSTEM,
    funcName: "dlsym",
    retType: DataType.BigInt,
    paramsType: [DataType.BigInt, DataType.String],
    paramsValue: [RTLD_DEFAULT, "kCFBooleanTrue"],
  }) as bigint;
  const trueBytes = Buffer.alloc(8);
  if (trueAddress)
    load({
      library: LIBSYSTEM,
      funcName: "memcpy",
      retType: DataType.BigInt,
      paramsType: [DataType.U8Array, DataType.BigInt, DataType.I64],
      paramsValue: [trueBytes, trueAddress, 8],
    });
  const cfTrue = trueBytes.readBigUInt64LE();
  // One delayed second attempt for a transient AX failure, never a write per hover.
  const enableLazyTree = (app: bigint, window: SnapWindowInfo, deadline: number) => {
    const { pid } = window;
    const previous = activation.get(pid);
    if (!cfTrue || previous === "done" || performance.now() >= deadline) return false;
    const frameworks = NodePath.join(window.appPath, "Contents/Frameworks");
    const electron =
      !previous && NodeFS.existsSync(NodePath.join(frameworks, "Electron Framework.framework"));
    const chromium = /\b(Chrome|Chromium|Brave Browser|Microsoft Edge|Arc|Vivaldi)\b/i.test(
      window.ownerName,
    );
    if (!previous && !electron && !chromium) {
      activation.set(pid, "done");
      return false;
    }
    const attributes = electron ? [keys.manual, keys.enhanced] : [keys.enhanced];
    for (const attr of attributes) {
      if (performance.now() >= deadline) {
        if (attr === attributes[0]) return false;
        activation.set(pid, "retry");
        return true;
      }
      const result = load({
        library: APP_SERVICES,
        funcName: "AXUIElementSetAttributeValue",
        retType: DataType.I32,
        paramsType: [DataType.BigInt, DataType.BigInt, DataType.BigInt],
        paramsValue: [app, attr, cfTrue],
      });
      if (result === AX_API_DISABLED) throw targetDenied;
      if (result === AX_CANNOT_COMPLETE && !previous) {
        activation.set(pid, "retry");
        return true;
      }
      if (result === 0 || attr === keys.enhanced) {
        activation.set(pid, "done");
        return result === 0;
      }
    }
    return false;
  };

  return {
    refreshWindows: (excludeWindowIds) => {
      const list = load({
        library: CG,
        funcName: "CGWindowListCopyWindowInfo",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.U32],
        paramsValue: [K_CG_WINDOW_LIST_ON_SCREEN_EXCLUDE_DESKTOP, 0],
      }) as bigint;
      if (list === 0n) return [];
      try {
        const count = arrayCount(list);
        const windows: SnapWindowInfo[] = [];
        for (let i = 0; i < count; i += 1) {
          const dict = arrayItem(list, i);
          if (dict === 0n) continue;
          const layer = readCfNumberI32(dictGet(dict, keys.layer));
          if (layer !== 0) continue;
          const alpha = readCfNumberF64(dictGet(dict, keys.alpha));
          if (alpha <= 0) continue;
          const windowId = readCfNumberI32(dictGet(dict, keys.num));
          if (excludeWindowIds.has(windowId)) continue;
          const boundsDict = dictGet(dict, keys.bounds);
          if (boundsDict === 0n) continue;
          const width = Math.round(readCfNumberF64(dictGet(boundsDict, keys.w)));
          const height = Math.round(readCfNumberF64(dictGet(boundsDict, keys.h)));
          if (width < 24 || height < 24) continue;
          const x = Math.round(readCfNumberF64(dictGet(boundsDict, keys.x)));
          const y = Math.round(readCfNumberF64(dictGet(boundsDict, keys.y)));
          const pid = readCfNumberI32(dictGet(dict, keys.pid));
          const ownerName = readCfString(dictGet(dict, keys.owner));
          const appPath = resolvePidAppPath(pid, ownerName);
          windows.push({
            windowId,
            pid,
            ownerName,
            title: pid === process.ppid ? readCfString(dictGet(dict, keys.name)) : "",
            appPath,
            bounds: { x, y, width, height },
          });
        }
        return windows;
      } finally {
        cfRelease(list);
      }
    },

    probeAtPoint: ({ x, y, window, excludeAxPid }) => {
      const axTrusted = load({
        library: APP_SERVICES,
        funcName: "AXIsProcessTrusted",
        retType: DataType.Boolean,
        paramsType: [],
        paramsValue: [],
      }) as boolean;
      if (!axTrusted || (excludeAxPid !== undefined && window.pid === excludeAxPid)) {
        return { axTrusted, elements: [] };
      }
      const appElem = load({
        library: APP_SERVICES,
        funcName: "AXUIElementCreateApplication",
        retType: DataType.BigInt,
        paramsType: [DataType.I32],
        paramsValue: [window.pid],
      }) as bigint;
      if (appElem === 0n) return { axTrusted, elements: [] };

      try {
        const deadline = performance.now() + 55;
        const outElem = Buffer.alloc(8);
        const err = load({
          library: APP_SERVICES,
          funcName: "AXUIElementCopyElementAtPosition",
          retType: DataType.I32,
          paramsType: [DataType.BigInt, DataType.Float, DataType.Float, DataType.U8Array],
          paramsValue: [appElem, x, y, outElem],
        }) as number;
        if (err === AX_API_DISABLED) throw targetDenied;
        let current = err === 0 ? outElem.readBigUInt64LE() : 0n;
        const elements: RawSnapElement[] = [];
        try {
          for (let depth = 0; depth < 10 && current && performance.now() < deadline; depth++) {
            const node = readNode(current, true);
            if (!node) break;
            const hit = current;
            current = node.next;
            try {
              if (node.role === "application" || node.role === "systemwide") break;
              if (node.bounds && rectContainsPoint(node.bounds, x, y))
                elements.push({ bounds: node.bounds, role: node.role, label: "" });
              if (depth === 0 && containers.has(node.role)) {
                descend(hit, x, y, deadline, 0, elements);
              }
            } finally {
              cfRelease(hit);
            }
          }
        } finally {
          cfRelease(current);
        }
        // A window wrapped in several empty groups is still a coarse hit.
        if (
          elements.every(({ role }) => containers.has(role)) &&
          enableLazyTree(appElem, window, deadline)
        ) {
          return { axTrusted, elements, retry: true };
        }
        return { axTrusted, elements };
      } catch (error) {
        if (error !== targetDenied) throw error;
        return { axTrusted: false, targetDenied: true, elements: [] };
      } finally {
        cfRelease(appElem);
      }
    },

    dispose: () => {
      cfRelease(childAttrs);
      cfRelease(ancestorAttrs);
      for (const key of Object.values(keys)) {
        cfRelease(key);
      }
    },
  };
}

async function createWindowsSnapBackend(): Promise<NativeSnapBackend> {
  const { DataType, load, open } = await import("ffi-rs");
  const USER32 = "qc-user32";
  const KERNEL32 = "qc-kernel32";
  open({ library: USER32, path: "user32.dll" });
  open({ library: KERNEL32, path: "kernel32.dll" });

  const DWM = "qc-dwm";
  const UIA = "qc-uia";
  try {
    const aware = load({
      library: USER32,
      funcName: "SetProcessDpiAwarenessContext",
      retType: DataType.I32,
      paramsType: [DataType.BigInt],
      paramsValue: [-4n],
    });
    if (!aware) throw new Error("DPI context unavailable");
  } catch {
    try {
      open({ library: "qc-shcore", path: "shcore.dll" });
      load({
        library: "qc-shcore",
        funcName: "SetProcessDpiAwareness",
        retType: DataType.I32,
        paramsType: [DataType.I32],
        paramsValue: [2],
      });
    } catch {
      /* The host may already have set process awareness. */
    }
  }
  let hasDwm = false;
  try {
    open({ library: DWM, path: "dwmapi.dll" });
    hasDwm = true;
  } catch {
    /* Use Win32 bounds. */
  }
  const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  const DWMWA_CLOAKED = 14;
  const dwmAttribute = (hwnd: bigint, attribute: number, out: Buffer) =>
    hasDwm &&
    load({
      library: DWM,
      funcName: "DwmGetWindowAttribute",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32],
      paramsValue: [hwnd, attribute, out, out.length],
    }) === 0;

  let initialized: boolean | undefined;
  const output = Buffer.alloc(65536);
  const initUia = () => {
    if (initialized !== undefined) return initialized;
    initialized = false;
    const dll = "t3_windows_snap_uia.dll";
    const resources = process.env.T3CODE_RESOURCES_PATH;
    const path = [
      process.env.T3CODE_WINDOWS_SNAP_UIA_DLL,
      resources && NodePath.join(resources, "windows-snap-uia", dll),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone worker loads a DLL matching its Node process.
      NodePath.resolve(__dirname, "../../../../native/windows-snap-uia/build", process.arch, dll),
    ].find((file) => file && NodeFS.existsSync(file));
    if (!path) return false;
    open({ library: UIA, path });
    initialized =
      load({
        library: UIA,
        funcName: "t3_win_uia_init",
        retType: DataType.I32,
        paramsType: [],
        paramsValue: [],
      }) === 0;
    return initialized;
  };

  const GW_HWNDNEXT = 2;
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const CWP_SKIPINVISIBLE = 0x0001;
  const CWP_SKIPTRANSPARENT = 0x0004;

  const getWindowRect = (hwnd: bigint, frame = false): SnapRect | null => {
    const rect = Buffer.alloc(16);
    const ok =
      (frame && dwmAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rect)) ||
      (load({
        library: USER32,
        funcName: "GetWindowRect",
        retType: DataType.Boolean,
        paramsType: [DataType.BigInt, DataType.U8Array],
        paramsValue: [hwnd, rect],
      }) as boolean);
    if (!ok) return null;
    const left = rect.readInt32LE(0);
    const top = rect.readInt32LE(4);
    const width = Math.max(0, rect.readInt32LE(8) - left);
    const height = Math.max(0, rect.readInt32LE(12) - top);
    if (width <= 0 || height <= 0) return null;
    return { x: left, y: top, width, height };
  };

  const getWindowText = (hwnd: bigint): string => {
    const buf = Buffer.alloc(1024);
    const len = load({
      library: USER32,
      funcName: "GetWindowTextW",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U8Array, DataType.I32],
      paramsValue: [hwnd, buf, buf.byteLength / 2],
    }) as number;
    return len > 0 ? buf.subarray(0, len * 2).toString("utf16le") : "";
  };

  const getWindowClassName = (hwnd: bigint): string => {
    const buf = Buffer.alloc(512);
    const len = load({
      library: USER32,
      funcName: "GetClassNameW",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U8Array, DataType.I32],
      paramsValue: [hwnd, buf, buf.byteLength / 2],
    }) as number;
    return len > 0 ? buf.subarray(0, len * 2).toString("utf16le") : "";
  };

  const isTransparentLayer = (hwnd: bigint) => {
    const WS_EX_LAYERED = 0x80000;
    const WS_EX_TRANSPARENT = 0x20;
    const flags = WS_EX_LAYERED | WS_EX_TRANSPARENT;
    const style = load({
      library: USER32,
      funcName: "GetWindowLongW",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.I32],
      paramsValue: [hwnd, -20],
    }) as number;
    return (style & flags) === flags;
  };

  const getWindowPid = (hwnd: bigint): number => {
    const out = Buffer.alloc(4);
    load({
      library: USER32,
      funcName: "GetWindowThreadProcessId",
      retType: DataType.U32,
      paramsType: [DataType.BigInt, DataType.U8Array],
      paramsValue: [hwnd, out],
    });
    return out.readUInt32LE(0);
  };

  const pidPathCache = new Map<number, string>();
  const getProcessPath = (pid: number): string => {
    const cached = pidPathCache.get(pid);
    if (cached !== undefined) return cached;
    const handle = load({
      library: KERNEL32,
      funcName: "OpenProcess",
      retType: DataType.BigInt,
      paramsType: [DataType.U32, DataType.Boolean, DataType.U32],
      paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, false, pid],
    }) as bigint;
    if (handle === 0n) return "";
    try {
      const buf = Buffer.alloc(2 * 4096);
      const size = Buffer.alloc(4);
      size.writeUInt32LE(buf.byteLength / 2, 0);
      const ok = load({
        library: KERNEL32,
        funcName: "QueryFullProcessImageNameW",
        retType: DataType.Boolean,
        paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U8Array],
        paramsValue: [handle, 0, buf, size],
      }) as boolean;
      const result = ok ? buf.subarray(0, size.readUInt32LE(0) * 2).toString("utf16le") : "";
      pidPathCache.set(pid, result);
      return result;
    } finally {
      load({
        library: KERNEL32,
        funcName: "CloseHandle",
        retType: DataType.Boolean,
        paramsType: [DataType.BigInt],
        paramsValue: [handle],
      });
    }
  };

  const chromiumLike = new Map<number, boolean>();
  return {
    refreshWindows: (excludeWindowIds) => {
      chromiumLike.clear();
      const windows: SnapWindowInfo[] = [];
      let hwnd = load({
        library: USER32,
        funcName: "GetTopWindow",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt],
        paramsValue: [0n],
      }) as bigint;

      let guard = 0;
      while (hwnd !== 0n && guard < 256) {
        guard += 1;
        const winId = Number(BigInt.asUintN(64, hwnd));
        if (!excludeWindowIds.has(winId)) {
          const visible = load({
            library: USER32,
            funcName: "IsWindowVisible",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt],
            paramsValue: [hwnd],
          }) as boolean;
          const iconic = visible
            ? (load({
                library: USER32,
                funcName: "IsIconic",
                retType: DataType.Boolean,
                paramsType: [DataType.BigInt],
                paramsValue: [hwnd],
              }) as boolean)
            : true;
          const cls = visible && !iconic ? getWindowClassName(hwnd) : "";
          const cloaked = Buffer.alloc(4);
          if (
            visible &&
            !iconic &&
            cls !== "Progman" &&
            cls !== "WorkerW" &&
            !(dwmAttribute(hwnd, DWMWA_CLOAKED, cloaked) && cloaked.readUInt32LE(0)) &&
            !isTransparentLayer(hwnd)
          ) {
            const bounds = getWindowRect(hwnd, true);
            if (bounds && bounds.width >= 24 && bounds.height >= 24) {
              const title = getWindowText(hwnd);
              let pid = getWindowPid(hwnd);
              if (cls === "ApplicationFrameWindow") {
                const core = load({
                  library: USER32,
                  funcName: "FindWindowExW",
                  retType: DataType.BigInt,
                  paramsType: [DataType.BigInt, DataType.BigInt, DataType.U8Array, DataType.BigInt],
                  paramsValue: [
                    hwnd,
                    0n,
                    Buffer.from("Windows.UI.Core.CoreWindow\0", "utf16le"),
                    0n,
                  ],
                }) as bigint;
                if (core) pid = getWindowPid(core) || pid;
              }
              const appPath = pid > 0 ? getProcessPath(pid) : "";
              const ownerName = appPath
                ? NodePath.basename(appPath).replace(/\.exe$/i, "")
                : title || "Window";
              if (title.trim().length > 0 || appPath.length > 0) {
                chromiumLike.set(
                  winId,
                  cls.startsWith("Chrome_WidgetWin_") ||
                    /^(chrome|msedge|electron)$/i.test(ownerName),
                );
                windows.push({
                  windowId: winId,
                  pid,
                  ownerName,
                  title,
                  appPath,
                  bounds,
                });
              }
            }
          }
        }
        hwnd = load({
          library: USER32,
          funcName: "GetWindow",
          retType: DataType.BigInt,
          paramsType: [DataType.BigInt, DataType.U32],
          paramsValue: [hwnd, GW_HWNDNEXT],
        }) as bigint;
      }
      return windows;
    },

    probeAtPoint: ({ x, y, window, excludeAxPid }) => {
      if (excludeAxPid !== undefined && window.pid === excludeAxPid)
        return { axTrusted: true, elements: [] };
      let uiaHung = false;
      try {
        if (initUia()) {
          const length = load({
            library: UIA,
            funcName: "t3_win_uia_probe",
            retType: DataType.I32,
            paramsType: [
              DataType.BigInt,
              DataType.I32,
              DataType.I32,
              DataType.U32,
              DataType.U32,
              DataType.U8Array,
              DataType.U32,
            ],
            paramsValue: [
              BigInt(window.windowId),
              Math.round(x),
              Math.round(y),
              45,
              chromiumLike.get(window.windowId) ? 1 : 0,
              output,
              output.length,
            ],
          }) as number;
          uiaHung = length === -3;
          if (length > 0 && length <= output.length) {
            const result = JSON.parse(output.toString("utf8", 0, length)) as {
              elements: RawSnapElement[];
              retry: boolean;
            };
            if (Array.isArray(result.elements))
              return { axTrusted: true, elements: result.elements, retry: result.retry === true };
          }
        }
      } catch {
        /* Fall back to HWND children when native UIA is unavailable. */
      }
      const elements: RawSnapElement[] = [];
      let currentHwnd = BigInt(window.windowId);
      for (let depth = 0; depth < 6; depth += 1) {
        const pt = Buffer.alloc(8);
        pt.writeInt32LE(Math.round(x), 0);
        pt.writeInt32LE(Math.round(y), 4);
        const mapped = load({
          library: USER32,
          funcName: "ScreenToClient",
          retType: DataType.Boolean,
          paramsType: [DataType.BigInt, DataType.U8Array],
          paramsValue: [currentHwnd, pt],
        }) as boolean;
        if (!mapped) break;
        // Pack POINT(x, y) into a single signed 64-bit integer for ffi-rs DataType.BigInt on Win64.
        const packedPoint = BigInt.asIntN(
          64,
          (BigInt(pt.readInt32LE(0) >>> 0) & 0xffffffffn) |
            ((BigInt(pt.readInt32LE(4) >>> 0) & 0xffffffffn) << 32n),
        );
        const child = load({
          library: USER32,
          funcName: "ChildWindowFromPointEx",
          retType: DataType.BigInt,
          paramsType: [DataType.BigInt, DataType.BigInt, DataType.U32],
          paramsValue: [currentHwnd, packedPoint, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT],
        }) as bigint;
        if (child === 0n || child === currentHwnd) break;
        const bounds = getWindowRect(child);
        if (bounds) {
          elements.unshift({
            bounds,
            role: getWindowClassName(child).toLowerCase() || "control",
            label: getWindowText(child),
          });
        }
        currentHwnd = child;
      }
      return { axTrusted: true, elements, uiaHung };
    },

    dispose: () => {
      if (initialized)
        load({
          library: UIA,
          funcName: "t3_win_uia_dispose",
          retType: DataType.Void,
          paramsType: [],
          paramsValue: [],
        });
    },
  };
}

function createNoopBackend(): NativeSnapBackend {
  return {
    refreshWindows: () => [],
    probeAtPoint: () => ({ axTrusted: false, elements: [] }),
    dispose: () => undefined,
  };
}

async function runWorker(): Promise<void> {
  let backend: NativeSnapBackend;
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node worker process runs outside the Effect runtime.
    const platform = NodeOS.platform();
    if (platform === "darwin") {
      backend = await createMacSnapBackend();
    } else if (platform === "win32") {
      backend = await createWindowsSnapBackend();
    } else {
      backend = createNoopBackend();
    }
  } catch {
    backend = createNoopBackend();
  }

  let cachedWindows: ReadonlyArray<SnapWindowInfo> = [];
  let cachedAtMs = 0;
  let cachedExcludeKey = "";

  const ensureWindows = (excludeWindowIds: ReadonlyArray<number>, force = false) => {
    const excludeKey = excludeWindowIds.join(",");
    const now = Date.now();
    if (!force && excludeKey === cachedExcludeKey && now - cachedAtMs < 350) {
      return cachedWindows;
    }
    cachedWindows = backend.refreshWindows(new Set(excludeWindowIds));
    cachedAtMs = now;
    cachedExcludeKey = excludeKey;
    return cachedWindows;
  };

  process.on("message", (raw: unknown) => {
    const msg = raw as SnapWorkerRequest | null;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "refresh-windows") {
      ensureWindows(msg.excludeWindowIds, true);
      return;
    }
    if (msg.type === "probe") {
      try {
        const windows = ensureWindows(msg.excludeWindowIds, false);
        const targetWindow =
          windows.find((candidate) => rectContainsPoint(candidate.bounds, msg.x, msg.y)) ?? null;
        if (!targetWindow) {
          process.send?.({
            type: "probe-result",
            id: msg.id,
            axTrusted: true,
            window: null,
            elements: [],
          } satisfies SnapWorkerResponse);
          return;
        }
        const probed = backend.probeAtPoint({
          x: msg.x,
          y: msg.y,
          window: targetWindow,
          ...(msg.excludeAxPid !== undefined ? { excludeAxPid: msg.excludeAxPid } : {}),
        });
        process.send?.({
          type: "probe-result",
          id: msg.id,
          ...probed,
          window: targetWindow,
        } satisfies SnapWorkerResponse);
      } catch {
        process.send?.({
          type: "probe-result",
          id: msg.id,
          axTrusted: false,
          window: null,
          elements: [],
        } satisfies SnapWorkerResponse);
      }
    }
  });

  const cleanup = () => {
    try {
      backend.dispose();
    } catch {
      // Ignore cleanup errors on exit.
    }
    process.exit(0);
  };

  process.once("disconnect", cleanup);
  process.once("SIGTERM", cleanup);
  process.once("SIGINT", cleanup);
  process.send?.({ type: "ready" } satisfies SnapWorkerResponse);
}

void runWorker();
