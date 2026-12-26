import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils";
import { ComposerSurface } from "./ComposerSurface";
import { ComposerBanner } from "./ComposerBanner";

export function ComposerForm({ className, ...props }: ComponentProps<"form">) {
  return (
    <form
      className={cn("mx-auto w-full min-w-0 max-w-(--chat-content-max-width)", className)}
      data-chat-composer-form="true"
      {...props}
    />
  );
}

export function ComposerQuestionDock({
  before,
  question,
  side,
}: {
  before?: ReactNode;
  question?: ReactNode;
  side?: ReactNode;
}) {
  return (
    <ComposerBanner.Dock>
      <ComposerBanner.Column>
        {before}
        {question ? (
          <ComposerBanner.Attachment>
            <ComposerBanner.Root data-chat-composer-top-drawer="true" variant="info">
              {question}
            </ComposerBanner.Root>
          </ComposerBanner.Attachment>
        ) : null}
      </ComposerBanner.Column>
      {side}
    </ComposerBanner.Dock>
  );
}

export function ComposerInputFrame({
  children,
  surfaceProps,
  ...props
}: ComponentProps<typeof ComposerSurface.Main> & {
  surfaceProps?: ComponentProps<"div"> & {
    "data-chat-composer-mobile-collapsed"?: "true" | "false";
  };
}) {
  return (
    <div className="relative">
      <ComposerSurface.Main data-inline-resting-controls="true" {...props}>
        <div
          {...surfaceProps}
          data-chat-composer-surface="true"
          className={cn(
            "rounded-2xl transition-[background-color] duration-200",
            "in-data-[thread-context-over]:bg-accent/45 in-data-[thread-context-over]:ring-1 in-data-[thread-context-over]:ring-inset in-data-[thread-context-over]:ring-primary/70",
            surfaceProps?.className,
          )}
        >
          {children}
        </div>
      </ComposerSurface.Main>
    </div>
  );
}

export function ComposerBody({
  collapsed = false,
  className,
  ...props
}: ComponentProps<"div"> & { collapsed?: boolean }) {
  return (
    <div
      data-chat-composer-body="true"
      className={cn("relative px-4 pb-2", "pt-3.5 sm:pt-4", collapsed && "hidden", className)}
      {...props}
    />
  );
}

export function ComposerFooter({
  leading,
  compact = false,
  children,
  className,
}: {
  leading?: ReactNode;
  compact?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-chat-composer-footer="true"
      className={cn("flex min-w-0 flex-nowrap items-center overflow-visible px-2 pb-2", className)}
    >
      {leading ? <div className="me-2">{leading}</div> : null}
      <div
        data-chat-composer-actions="right"
        data-chat-composer-transition-actions="true"
        data-chat-composer-primary-actions-compact={compact ? "true" : "false"}
        className="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2"
      >
        {children}
      </div>
    </div>
  );
}

export interface ComposerProductQuestion {
  question: import("../../session-logic").PendingUserInput["questions"][number];
  questionIndex: number;
  questionCount: number;
  answers: Record<
    string,
    import("@t3tools/client-runtime/state/pending-user-input").PendingUserInputDraftAnswer
  >;
  text: string;
  cursor: number;
  busy: boolean;
  canSubmit: boolean;
  questionAction?: ReactNode;
  otherOptions?: { label: string; startIndex: number } | undefined;
  onTextChange: (text: string, cursor: number) => void;
  onSelect: (questionId: string, value: string) => void;
  onSubmit: () => void;
  onPrevious?: (() => void) | undefined;
  onDismiss: () => void;
}
