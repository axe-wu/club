import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  describeApprovalCommand,
  fullAccessOverrideExplanation,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";
import { ClubRuntimeApprovalCard, type ClubApprovalTaskContext } from "../../club/ClubApprovalCard";
import { useClubWorkspaceLayout } from "../../club/ClubWorkspaceLayout";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

function ChildApproval({
  entry,
  taskContext,
  onOpenSession,
}: {
  entry: ChildThreadApproval;
  taskContext?: ClubApprovalTaskContext | undefined;
  onOpenSession?: (() => void) | undefined;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const clubLayout = useClubWorkspaceLayout();
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const command = approval.requestKind === "command" ? approval.detail : undefined;
  const commandDescription = command
    ? describeApprovalCommand(command, messages, { cwd: approval.commandContext?.cwd })
    : undefined;
  const handleRespond = async (
    requestId: ChildThreadApproval["approval"]["requestId"],
    decision: Parameters<typeof respond>[0]["input"]["decision"],
  ) => {
    if (!canRespond || responding) return;
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: { threadId: entry.thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt("Failed to submit approval decision."),
      );
    }
    setResponding(false);
    return result;
  };

  if (clubLayout !== null) {
    return (
      <div>
        <ClubRuntimeApprovalCard
          approval={approval}
          agentName={entry.title}
          taskContext={taskContext}
          canOperateThread={canRespond}
          isResponding={responding}
          onRespondToApproval={handleRespond}
          onOpenSession={onOpenSession}
        />
        {error !== null ? (
          <p role="alert" className="mt-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label={gt("Approval from {title}", { title: entry.title })}
      className="rounded-lg border border-border bg-background p-3.5 text-xs"
    >
      <p className="font-medium text-muted-foreground">
        <T>
          Approval needed from <Var>{entry.title}</Var>
        </T>
      </p>
      {commandDescription?.title ? (
        <p className="mt-1.5 text-sm font-semibold leading-snug text-foreground">
          {commandDescription.title}
        </p>
      ) : null}
      {approval.contextNote ? (
        <p className="mt-2 rounded-md bg-muted/45 px-2.5 py-1.5 leading-5 text-muted-foreground">
          {approval.contextNote}
        </p>
      ) : null}
      {commandDescription?.whyPrompted ? (
        <p className="mt-2 text-sm leading-5 text-foreground/90">
          {commandDescription.whyPrompted}
        </p>
      ) : null}
      {commandDescription?.targets?.length ? (
        <ul className="mt-1.5 space-y-1">
          {commandDescription.targets.map((pathItem) => (
            <li key={pathItem} className="flex items-start gap-2 leading-5">
              <span
                aria-hidden
                className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/70"
              />
              <code className="min-w-0 font-mono text-xs leading-5 break-words text-foreground/90">
                {pathItem}
              </code>
            </li>
          ))}
        </ul>
      ) : null}
      {command ? (
        commandDescription?.title ? (
          <details className="mt-2">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              <T>View command</T>
            </summary>
            <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/75 bg-code px-2.5 py-2 font-mono text-xs leading-5">
              {command}
            </pre>
          </details>
        ) : (
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-(length:--font-size-code,var(--text-sm)) leading-relaxed">
            {command}
          </pre>
        )
      ) : (
        <p className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm">
          {approval.detail || approval.requestKind}
        </p>
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          presentation="inline"
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={handleRespond}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({
  threadRef,
  taskContext,
  onOpenSession,
}: {
  threadRef: ScopedThreadRef | null;
  taskContext?: ClubApprovalTaskContext | undefined;
  onOpenSession?: (() => void) | undefined;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          taskContext={taskContext}
          onOpenSession={onOpenSession}
        />
      ))}
    </div>
  );
}
