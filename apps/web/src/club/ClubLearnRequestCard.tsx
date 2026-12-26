import { useAtomValue } from "@effect/atom-react";
import {
  describeClubMemoryCardCopy,
  describeClubMemoryScope,
  formatClubMemorySettledLabel,
  isClubMemoryRemoval,
  validateClubMemoryDecision,
  type ClubMemoryRequestStatus,
  type ClubMemoryRequestTarget,
} from "@t3tools/client-runtime/club-request-cards";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ClubMemoryScope,
  EnvironmentId,
  HubRoomMemoryRequest,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { BookMarkedIcon, CheckIcon, MinusIcon, PencilIcon, XIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { WorkLogRow } from "../components/chat/WorkLog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { clubLearnEnvironment, notifyAgentMemoryChanged } from "../state/clubLearn";
import { useProjects, useQuietThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { answerClubHubRoomMemoryRequest } from "./clubHubStore";

type LearnRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "learn_request" }>;

export type ClubLearnRequestCardProps =
  | {
      readonly environmentId: EnvironmentId;
      readonly item: LearnRequestItem;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
    }
  | {
      readonly request: HubRoomMemoryRequest;
      readonly canAnswer: boolean;
      readonly onAnswered?: ((updated: HubRoomMemoryRequest) => void) | undefined;
    };

export function ClubLearnRequestCard(props: ClubLearnRequestCardProps) {
  const gt = useGT();
  if ("request" in props) {
    const { request, canAnswer, onAnswered } = props;
    return (
      <MemoryCard
        status={request.status}
        summary={request.summary}
        scope="room"
        target="memory"
        oldContent={request.oldContent}
        initialContent={request.newContent}
        canAnswer={canAnswer}
        readOnlyNotice={gt(
          "Only the requester or group owner can confirm writing to the project Notebook.",
        )}
        dataAttributes={{ "data-club-hub-memory-request": request.id }}
        cardClassName="max-w-md"
        onSubmit={async (decision, editedContent) => {
          try {
            const updated = await answerClubHubRoomMemoryRequest({
              roomId: request.sourceRoomId,
              requestId: request.id,
              decision,
              ...(editedContent !== undefined ? { editedContent } : {}),
            });
            onAnswered?.(updated);
            return null;
          } catch (reason) {
            return reason instanceof Error
              ? reason.message
              : gt("Couldn't update the project Notebook");
          }
        }}
      />
    );
  }
  return <ThreadLearnCard environmentId={props.environmentId} item={props.item} />;
}

function ThreadLearnCard({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: LearnRequestItem;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, item.threadId));
  const project = useProjects().find(
    (c) => c.environmentId === environmentId && c.id === thread?.projectId,
  );
  const canAnswer = useAtomValue(clubLearnEnvironment.answerRequest.permissionAtom(environmentId));
  const answer = useAtomCommand(clubLearnEnvironment.answerRequest, {
    label: "club learn answer",
    reportFailure: false,
    reportDefect: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  return (
    <MemoryCard
      status={item.learnStatus}
      summary={item.summary}
      scope={item.scope}
      target={item.target}
      targetPath={item.targetPath}
      oldContent={item.oldContent}
      initialContent={item.newContent ?? item.content}
      failure={item.failure}
      canAnswer={canAnswer}
      readOnlyNotice={gt("This connection is read-only, so memory can't be saved.")}
      dataAttributes={{ "data-v2-item-type": item.type }}
      showScopeTooltip
      onSubmit={async (decision, editedContent) => {
        const result = await answer({
          environmentId,
          input: {
            threadId: item.threadId,
            turnItemId: item.id,
            decision,
            ...(editedContent !== undefined ? { editedContent } : {}),
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          return failure instanceof Error ? failure.message : String(failure);
        }
        if (decision === "confirm") {
          const agentId = item.scopeId || thread?.club?.agentId;
          if (item.scope === "agent" && agentId) {
            notifyAgentMemoryChanged(environmentId, agentId);
          } else if (item.target === "skill" && project && thread?.modelSelection.instanceId) {
            void refreshProviders({
              environmentId,
              input: {
                instanceId: thread.modelSelection.instanceId,
                cwd: project.workspaceRoot,
                fresh: true,
              },
            });
          }
        }
        return null;
      }}
    />
  );
}

function MemoryCard(props: {
  readonly status: ClubMemoryRequestStatus;
  readonly summary: string;
  readonly scope?: ClubMemoryScope | undefined;
  readonly target: ClubMemoryRequestTarget;
  readonly targetPath?: string | undefined;
  readonly oldContent?: string | undefined;
  readonly initialContent: string;
  readonly failure?: string | undefined;
  readonly canAnswer: boolean;
  readonly readOnlyNotice: string;
  readonly showScopeTooltip?: boolean;
  readonly cardClassName?: string;
  readonly dataAttributes: Readonly<Record<string, string>>;
  readonly onSubmit: (
    decision: "confirm" | "decline",
    editedContent?: string,
  ) => Promise<string | null>;
}) {
  const messages = useMessages();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(props.initialContent);
  const [submitting, setSubmitting] = useState<"confirm" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (props.status !== "pending") {
    const Icon =
      props.status === "saved" ? CheckIcon : props.status === "failed" ? XIcon : MinusIcon;
    return (
      <WorkLogRow
        {...props.dataAttributes}
        data-club-learn-status={props.status}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={formatClubMemorySettledLabel(
          {
            ...props,
            status: props.status,
            isRemoval: isClubMemoryRemoval(props.oldContent, props.initialContent),
          },
          messages,
        )}
      />
    );
  }

  const scopeInfo = describeClubMemoryScope(props, messages);
  const copy = describeClubMemoryCardCopy(
    {
      editing,
      submittingConfirm: submitting === "confirm",
      isRemoval: isClubMemoryRemoval(props.oldContent, draft),
    },
    messages,
  );

  const submit = async (decision: "confirm" | "decline") => {
    if (submitting !== null) return;
    const validation = validateClubMemoryDecision(
      { decision, oldContent: props.oldContent, initialContent: props.initialContent, draft },
      messages,
    );
    if (!validation.ok) return setError(validation.error);
    setSubmitting(decision);
    setError(null);
    const failure = await props
      .onSubmit(decision, validation.editedContent)
      .finally(() => setSubmitting(null));
    if (failure !== null) setError(failure);
  };

  return (
    <div
      {...props.dataAttributes}
      data-club-learn-card=""
      className={`flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-card p-3.5${props.cardClassName ? ` ${props.cardClassName}` : ""}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <BookMarkedIcon aria-hidden className="size-4 shrink-0 text-primary" />
        <span className="text-xs font-medium text-muted-foreground">{scopeInfo.heading}</span>
        {props.showScopeTooltip ? (
          <Tooltip>
            <TooltipTrigger render={<span className="ml-auto inline-flex" />}>
              <Badge variant="outline" size="sm">
                {scopeInfo.badgeLabel}
              </Badge>
            </TooltipTrigger>
            <TooltipPopup side="top">{scopeInfo.tooltip}</TooltipPopup>
          </Tooltip>
        ) : (
          <span className="ml-auto inline-flex">
            <Badge variant="outline" size="sm">
              {scopeInfo.badgeLabel}
            </Badge>
          </span>
        )}
      </div>
      <p className="text-sm font-medium leading-snug text-foreground">{props.summary}</p>
      {props.oldContent !== undefined ? (
        <div className="space-y-1.5 border-t border-border/60 pt-2 text-xs leading-relaxed">
          <div className="text-muted-foreground line-through whitespace-pre-wrap">
            {props.oldContent}
          </div>
          {editing ? (
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              placeholder={copy.replacePlaceholder}
              aria-label={copy.replaceAriaLabel}
            />
          ) : draft.trim().length > 0 ? (
            <div className="text-foreground whitespace-pre-wrap">{draft}</div>
          ) : (
            <div className="text-destructive">{copy.removalNotice}</div>
          )}
        </div>
      ) : editing ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          aria-label={copy.addAriaLabel}
        />
      ) : draft.trim() !== props.summary.trim() ? (
        <p className="border-t border-border/60 pt-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {draft}
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {props.canAnswer ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting !== null}
            onClick={() => setEditing((v) => !v)}
          >
            <PencilIcon className="size-3 shrink-0" aria-hidden="true" />
            {copy.editToggle}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={submitting !== null}
              onClick={() => void submit("decline")}
            >
              {copy.decline}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={submitting !== null}
              onClick={() => void submit("confirm")}
            >
              {copy.confirm}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{props.readOnlyNotice}</p>
      )}
    </div>
  );
}
