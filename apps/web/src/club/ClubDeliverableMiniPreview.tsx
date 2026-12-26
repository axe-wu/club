import { extractHtmlRenders } from "@t3tools/client-runtime/club-deliverables";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { FileCodeIcon, ImageIcon } from "lucide-react";
import type { ReactNode } from "react";

import { HtmlRenderFrame } from "../components/chat/HtmlRenderFrame";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import {
  WorkspaceBrowserPreview,
  WorkspaceImagePreview,
} from "../components/files/FilePreviewPanel";
import type { PreviewMiniPlayerDeliverable } from "../previewMiniPlayerStore";
import { useEnvironmentScope } from "../state/session";
import { useThreadProjection } from "../state/entities";
import { ClubDeliverableAnnotator } from "./ClubDeliverableAnnotator";
import { deliverableAnnotationPage } from "./deliverableAnnotations";

const fileName = (path: string) => path.split("/").pop() ?? path;

/** The page an Agent re-renders under the same title replaces the one the window opened on. */
function useLatestHtmlRender(
  threadRef: ScopedThreadRef,
  deliverable: Extract<PreviewMiniPlayerDeliverable, { type: "html-render" }>,
) {
  const projection = useThreadProjection(threadRef);
  const opened = deliverable.htmlRender;
  return (
    extractHtmlRenders(projection?.projection?.visibleTurnItems).find(
      (render) => render.title === opened.title,
    ) ?? opened
  );
}

function MiniHeader(props: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly action: ReactNode;
}) {
  // The right edge leaves room for the window's drag handle.
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/70 bg-background ps-3 pe-8">
      <span className="shrink-0 text-muted-foreground" aria-hidden="true">
        {props.icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        {props.title}
      </span>
      {props.action}
    </div>
  );
}

/**
 * A deliverable inside the floating preview window: the conversation stays in view, the page
 * refreshes as the Agent changes it, and notes marked here go straight to the composer below.
 */
export function ClubDeliverableMiniPreview(props: {
  readonly threadRef: ScopedThreadRef;
  readonly deliverable: PreviewMiniPlayerDeliverable;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, deliverable } = props;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const shell = (input: {
    readonly title: string;
    readonly surface: "html" | "image";
    readonly cwd: string | null;
    readonly relativePath?: string;
    readonly children: ReactNode;
  }) => (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <ClubDeliverableAnnotator
        threadRef={threadRef}
        page={deliverableAnnotationPage({
          cwd: input.cwd,
          name: fileName(input.title),
          ...(input.relativePath ? { relativePath: input.relativePath } : {}),
        })}
        surface={input.surface}
        canOperate={canOperate}
        // The conversation is already beside the window.
        onOpenConversation={() => {}}
        renderHeader={(action) => (
          <MiniHeader
            icon={
              input.surface === "html" ? (
                <FileCodeIcon className="size-3.5" />
              ) : (
                <ImageIcon className="size-3.5" />
              )
            }
            title={input.title}
            action={action}
          />
        )}
      >
        {input.children}
      </ClubDeliverableAnnotator>
    </div>
  );

  switch (deliverable.type) {
    case "html-render":
      return (
        <HtmlRenderMiniPreview threadRef={threadRef} deliverable={deliverable} shell={shell} />
      );
    case "attachment":
      return shell({
        title: deliverable.attachment.name,
        surface: "image",
        cwd: null,
        children: (
          <AttachmentFilePreview
            name={deliverable.attachment.name}
            mimeType={deliverable.attachment.mimeType}
            sizeBytes={deliverable.attachment.sizeBytes}
            asset={{
              environmentId: threadRef.environmentId,
              attachmentId: deliverable.attachment.id,
            }}
            threadRef={threadRef}
          />
        ),
      });
    case "workspace-file": {
      const absolutePath = resolvePathLinkTarget(deliverable.relativePath, deliverable.cwd);
      const image = filePreviewKind({ name: deliverable.relativePath }) === "image";
      const preview = image ? (
        <WorkspaceImagePreview
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
          draft={false}
          absolutePath={absolutePath}
          workspaceRoot={deliverable.cwd}
          alt={deliverable.relativePath}
          workspaceMutationId={props.workspaceMutationId}
        />
      ) : (
        <WorkspaceBrowserPreview
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
          draft={false}
          absolutePath={absolutePath}
          workspaceRoot={deliverable.cwd}
          title={deliverable.relativePath}
          workspaceMutationId={props.workspaceMutationId}
        />
      );
      return shell({
        title: deliverable.relativePath,
        surface: image ? "image" : "html",
        cwd: deliverable.cwd,
        relativePath: deliverable.relativePath,
        children: preview,
      });
    }
  }
}

function HtmlRenderMiniPreview(props: {
  readonly threadRef: ScopedThreadRef;
  readonly deliverable: Extract<PreviewMiniPlayerDeliverable, { type: "html-render" }>;
  readonly shell: (input: {
    readonly title: string;
    readonly surface: "html" | "image";
    readonly cwd: string | null;
    readonly children: ReactNode;
  }) => ReactNode;
}) {
  const htmlRender = useLatestHtmlRender(props.threadRef, props.deliverable);
  return props.shell({
    title: htmlRender.title,
    surface: "html",
    cwd: null,
    children: (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <HtmlRenderFrame
          key={htmlRender.attachmentId}
          environmentId={props.threadRef.environmentId}
          htmlRender={htmlRender}
          threadRef={props.threadRef}
        />
      </div>
    ),
  });
}
