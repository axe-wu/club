import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { documentPreviewTarget, workspaceFileMediaResource } from "./documentPreviewTarget";

describe("documentPreviewTarget", () => {
  it("keeps the right panel while it is closed or already showing files", () => {
    for (const activePanel of [null, "file", "files"] as const) {
      expect(
        documentPreviewTarget({ file: { name: "README.md", mimeType: "" }, activePanel }),
      ).toBe("panel");
    }
  });

  it("opens markdown, web pages and code in a dialog when the panel is busy", () => {
    for (const activePanel of [
      "preview",
      "terminal",
      "diff",
      "side-chat",
      "pull-request",
    ] as const) {
      for (const file of [
        { name: "README.md", mimeType: "text/markdown" },
        { name: "report.html", mimeType: "text/html" },
        { name: "main.ts", mimeType: "video/mp2t" },
        { name: "notes.txt", mimeType: "text/plain" },
      ]) {
        expect(documentPreviewTarget({ file, activePanel })).toBe("dialog");
      }
    }
  });

  it("leaves other files to the panel even when it is busy", () => {
    for (const file of [
      { name: "spec.pdf", mimeType: "application/pdf" },
      { name: "deck.pptx", mimeType: "" },
      { name: "clip.mp4", mimeType: "video/mp4" },
      { name: "archive.zip", mimeType: "application/zip" },
    ]) {
      expect(documentPreviewTarget({ file, activePanel: "preview" })).toBe("panel");
    }
  });
});

describe("workspaceFileMediaResource", () => {
  const threadId = ThreadId.make("thread-1");

  it("requests disposition=attachment for text/code/markdown files including .worktrees paths", () => {
    for (const filePath of [
      "README.md",
      ".worktrees/fix-club-file-preview/apps/web/src/components/ChatView.tsx",
      "package.json",
      "Makefile",
    ]) {
      const result = workspaceFileMediaResource({
        threadId,
        path: filePath,
        cwd: "/repo",
      });
      expect(result.resolvedPath).toBe(`/repo/${filePath}`);
      expect(result.resource).toEqual({
        _tag: "media-file",
        threadId,
        path: `/repo/${filePath}`,
        disposition: "attachment",
      });
    }
  });

  it("keeps inline disposition for browser/media previewable files and preserves absolute paths without cwd", () => {
    expect(
      workspaceFileMediaResource({
        threadId,
        path: ".worktrees/demo/report.html",
        cwd: "/repo",
      }),
    ).toEqual({
      name: "report.html",
      resolvedPath: "/repo/.worktrees/demo/report.html",
      resource: {
        _tag: "media-file",
        threadId,
        path: "/repo/.worktrees/demo/report.html",
      },
    });

    expect(
      workspaceFileMediaResource({
        threadId,
        path: "/Users/dev/.agents/skills/demo/SKILL.md",
        cwd: undefined,
      }),
    ).toEqual({
      name: "SKILL.md",
      resolvedPath: "/Users/dev/.agents/skills/demo/SKILL.md",
      resource: {
        _tag: "media-file",
        threadId,
        path: "/Users/dev/.agents/skills/demo/SKILL.md",
        disposition: "attachment",
      },
    });
  });
});
