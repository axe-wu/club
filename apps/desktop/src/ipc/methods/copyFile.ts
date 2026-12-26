// @effect-diagnostics nodeBuiltinImport:off - Native clipboard copies need lstat, exclusive files and file URLs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Clock from "effect/Clock";
import {
  DesktopCopyFileInputSchema,
  DesktopCopyFileResultSchema,
  type DesktopCopyFileResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const COPY_DIRECTORY = "clipboard-files";
const COPY_PREFIX = "copy-";
const COPY_GRACE_MS = 60 * 60 * 1000;
const CLIPBOARD_FILE_TYPE = "text/uri-list";
const validInput = Schema.is(DesktopCopyFileInputSchema);
const copyMutex = Semaphore.makeUnsafe(1);
let latestCopy = 0;

function copiedFileName(input: string): string {
  const clean = input
    .replace(/[<>:"/\\|?*\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "_")
    .trim()
    .replace(/[ .]+$/, "");
  const reserved = /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
  const name = reserved.test(clean) ? `_${clean}` : clean || "file";
  if (Buffer.byteLength(name) <= 240) return name;
  const extension = NodePath.extname(name);
  const suffix = Buffer.byteLength(extension) <= 32 ? extension : "";
  let truncated = "";
  for (const character of name.slice(0, name.length - suffix.length)) {
    if (Buffer.byteLength(truncated + character + suffix) > 240) break;
    truncated += character;
  }
  return truncated.replace(/[ .]+$/, "") + suffix || "file";
}

function supportsFileClipboard(platform: NodeJS.Platform) {
  return (
    (platform === "darwin" || platform === "win32" || platform === "linux") &&
    typeof Electron.ClipboardItem === "function" &&
    typeof Electron.clipboard.write === "function"
  );
}

async function copyRoot(stateDir: string, platform: NodeJS.Platform, create: boolean) {
  if (create) await NodeFSP.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const root = NodePath.join(await NodeFSP.realpath(stateDir), COPY_DIRECTORY);
  if (create) {
    await NodeFSP.mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const info = await NodeFSP.lstat(root);
  if (!info.isDirectory() || (platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Invalid clipboard staging directory");
  }
  return root;
}

async function removeCopy(directory: string) {
  await NodeFSP.rm(directory, { recursive: true, force: true }).catch(() => undefined);
}

async function sweepCopies(root: string, now: number, activeDirectory?: string) {
  const cutoff = now - COPY_GRACE_MS;
  for (const entry of await NodeFSP.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^copy-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const directory = NodePath.join(root, entry.name);
    if (directory === activeDirectory) continue;
    const info = await NodeFSP.lstat(directory).catch(() => null);
    if (info?.isDirectory() && info.mtimeMs < cutoff) await removeCopy(directory);
  }
}

async function markDownloaded(target: string, platform: NodeJS.Platform, now: number) {
  if (platform === "win32") {
    await NodeFSP.writeFile(`${target}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
  } else if (platform === "darwin") {
    const timestamp = Math.floor(now / 1000).toString(16);
    await new Promise<void>((resolve, reject) =>
      NodeChildProcess.execFile(
        "/usr/bin/xattr",
        ["-w", "com.apple.quarantine", `0081;${timestamp};Club;`, target],
        { timeout: 5_000 },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
  }
}

export const copyFile = makeIpcMethod({
  channel: IpcChannels.COPY_FILE_CHANNEL,
  // Validate privately so IPC decode errors cannot include filenames or file bytes.
  payload: Schema.Unknown,
  result: DesktopCopyFileResultSchema,
  handler: Effect.fnUntraced(function* (input) {
    const { platform, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    if (!supportsFileClipboard(platform) || !validInput(input)) return "failed" as const;
    const now = yield* Clock.currentTimeMillis;
    const copyId = ++latestCopy;
    return yield* copyMutex.withPermit(
      Effect.promise(async (): Promise<DesktopCopyFileResult> => {
        if (copyId !== latestCopy) return "superseded";
        let directory: string | undefined;
        let copied = false;
        try {
          const root = await copyRoot(stateDir, platform, true);
          directory = await NodeFSP.mkdtemp(NodePath.join(root, COPY_PREFIX));
          const target = NodePath.join(directory, copiedFileName(input.name));
          await NodeFSP.writeFile(target, input.bytes, { flag: "wx", mode: 0o600 });
          await markDownloaded(target, platform, now);
          // Wayland can silently drop writes from an unfocused app.
          if (platform === "linux" && !Electron.BrowserWindow.getFocusedWindow()) return "failed";
          if (copyId !== latestCopy) return "superseded";
          const uri = NodeURL.pathToFileURL(target).href;
          await Electron.clipboard.write([
            new Electron.ClipboardItem({
              [CLIPBOARD_FILE_TYPE]: uri,
              ...(platform === "linux"
                ? {
                    'electron application/osclipboard;format="x-special/gnome-copied-files"': `copy\n${uri}`,
                  }
                : {}),
            }),
          ]);
          copied = true;
          // A receiving app can still be pasting the previous file.
          await sweepCopies(root, now, directory).catch(() => undefined);
          return "copied";
        } catch {
          return "failed";
        } finally {
          if (!copied && directory !== undefined) await removeCopy(directory);
        }
      }),
    );
  }),
});

export const removeStaleFileCopies = Effect.gen(function* () {
  const { platform, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  yield* Effect.promise(() => Electron.app.whenReady());
  if (!supportsFileClipboard(platform)) return;
  if (platform === "linux" && !Electron.BrowserWindow.getFocusedWindow()) {
    // Wayland only exposes the clipboard to the focused app.
    yield* Effect.callback<void>((resume) => {
      const onFocus = () => resume(Effect.void);
      Electron.app.once("browser-window-focus", onFocus);
      return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
    });
  }
  const now = yield* Clock.currentTimeMillis;
  yield* copyMutex.withPermit(
    Effect.promise(async () => {
      try {
        const root = await copyRoot(stateDir, platform, false);
        if (!(await Electron.clipboard.has(CLIPBOARD_FILE_TYPE))) await sweepCopies(root, now);
      } catch {
        // Preserve copies if the clipboard or staging directory is unavailable.
      }
    }),
  );
});
