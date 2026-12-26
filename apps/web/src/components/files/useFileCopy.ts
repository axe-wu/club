import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  WORKSPACE_FILE_DOWNLOAD_MAX_BYTES,
  type AssetResource,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";
import { msg, useMessages } from "gt-react";

import { assetEnvironment } from "~/state/assets";
import { readEnvironmentScope, readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { toastManager } from "../ui/toast";

type WorkspaceDownload = Extract<AssetResource, { _tag: "workspace-file" }> & {
  readonly disposition: "attachment";
};
type CopyResource =
  | WorkspaceDownload
  | Extract<AssetResource, { _tag: "attachment" | "tool-output-image" }>;

export function workspaceFileCopyResource(
  threadId: ThreadId,
  path: string | null,
): WorkspaceDownload | null {
  if (!path || isHostPath(path) || path.startsWith("\\") || path.split("/").includes("..")) {
    return null;
  }
  if (path === "." || path.endsWith("/")) return null;
  return { _tag: "workspace-file", threadId, path, disposition: "attachment" };
}

// Each copy gets a fresh server grant from the active environment. The desktop process
// receives only the resulting bytes and display name, never a filesystem path or URL.
async function readCopyBytes(url: string, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (
    response.status !== 200 ||
    /^text\/html\b/i.test(response.headers.get("content-type") ?? "") ||
    Number(response.headers.get("content-length")) > WORKSPACE_FILE_DOWNLOAD_MAX_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("File download failed");
  }

  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > WORKSPACE_FILE_DOWNLOAD_MAX_BYTES) throw new Error("File too large");
        chunks.push(chunk.value);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

let activeCopy: AbortController | undefined;

export function useFileCopy(environmentId: EnvironmentId | null, workspaceFile = true) {
  const scope = workspaceFile ? AuthFilesystemReadScope : AuthOrchestrationReadScope;
  const canRead = useEnvironmentScope(environmentId, scope);
  const m = useMessages();
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (environmentId === null || !canRead || typeof desktop?.copyFile !== "function") return null;
  const copyFile = desktop.copyFile;

  return async (resolveResource: () => CopyResource | null | Promise<CopyResource | null>) => {
    activeCopy?.abort();
    const copy = new AbortController();
    activeCopy = copy;
    const toast = toastManager.add({ type: "loading", title: m(msg("Copying file…")) });
    try {
      const connection = readPreparedConnection(environmentId);
      const stillAuthorized = () =>
        readPreparedConnection(environmentId) === connection &&
        readEnvironmentScope(environmentId, scope);
      if (!connection || !stillAuthorized()) throw new Error("File access unavailable");
      const resource = await resolveResource();
      copy.signal.throwIfAborted();
      if (!resource || !stillAuthorized()) throw new Error("File access unavailable");
      const result = await createUrl({ environmentId, input: { resource } });
      copy.signal.throwIfAborted();
      if (result._tag === "Failure" || !stillAuthorized())
        throw new Error("File access unavailable");
      const { relativeUrl } = result.value;
      if (!/^\/api\/assets\/[\w-]+\.[\w-]+\/[^/?#]+$/.test(relativeUrl)) {
        throw new Error("Invalid file grant");
      }
      const fileName = decodeURIComponent(relativeUrl.slice(relativeUrl.lastIndexOf("/") + 1));
      const url = resolveAssetUrl(connection.httpBaseUrl, relativeUrl);
      if (!url) throw new Error("Invalid file grant");
      const bytes = await readCopyBytes(
        url,
        AbortSignal.any([copy.signal, AbortSignal.timeout(60_000)]),
      );
      copy.signal.throwIfAborted();
      if (!stillAuthorized()) throw new Error("File access unavailable");
      const status = await copyFile({ name: fileName, bytes });
      copy.signal.throwIfAborted();
      if (status === "superseded") {
        toastManager.close(toast);
      } else if (status === "copied") {
        toastManager.update(toast, { type: "success", title: m(msg("File copied")) });
      } else {
        throw new Error("Clipboard write failed");
      }
    } catch {
      if (copy.signal.aborted) toastManager.close(toast);
      else toastManager.update(toast, { type: "error", title: m(msg("Could not copy file")) });
    } finally {
      if (activeCopy === copy) activeCopy = undefined;
    }
  };
}
