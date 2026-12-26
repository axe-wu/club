import type { AssetResource, ThreadId } from "@t3tools/contracts";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import {
  documentDialogPreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";

import type { RightPanelKind } from "../../rightPanelStore";

/**
 * Where a clicked document opens. The right panel stays the home for file previews; markdown,
 * web pages and code open in a dialog only when the panel is busy with something else, so the
 * preview does not replace the browser, terminal or diff the user is working in.
 */
export function documentPreviewTarget(input: {
  readonly file: { readonly name: string; readonly mimeType?: string };
  /** The surface the open right panel shows, or null while the panel is closed. */
  readonly activePanel: RightPanelKind | null;
}): "panel" | "dialog" {
  if (documentDialogPreviewKind(input.file) === null) return "panel";
  if (input.activePanel === null) return "panel";
  return input.activePanel === "file" || input.activePanel === "files" ? "panel" : "dialog";
}

/**
 * Non-inline-previewable files (`.md`, `.ts`, `.json`, etc.) must request `disposition: "attachment"`
 * so `AssetAccess` serves their raw bytes to `fetch()`, while `.html`/`.pdf`/media stay inline.
 */
export function workspaceFileMediaResource(input: {
  readonly threadId: ThreadId;
  readonly path: string;
  readonly cwd: string | undefined;
}): {
  readonly name: string;
  readonly resolvedPath: string;
  readonly resource: Extract<AssetResource, { _tag: "media-file" }>;
} {
  const resolvedPath =
    input.cwd !== undefined ? resolvePathLinkTarget(input.path, input.cwd) : input.path;
  const name = resolvedPath.split(/[\\/]/).at(-1) || input.path;
  const dotIndex = name.lastIndexOf(".");
  const extension = dotIndex > 0 ? name.slice(dotIndex) : "";
  const inlinePreviewable = hostPreviewMimeTypeFromExtension(extension) !== null;
  return {
    name,
    resolvedPath,
    resource: {
      _tag: "media-file",
      threadId: input.threadId,
      path: resolvedPath,
      ...(inlinePreviewable ? {} : { disposition: "attachment" as const }),
    },
  };
}
