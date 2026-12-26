import { useAtomValue } from "@effect/atom-react";
import type {
  ChatAttachment,
  ClubAgent,
  ClubMemory,
  MessageId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { CLUB_PRIVATE_MEMORY_MAX_BYTES } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, LocateIcon, PencilIcon } from "lucide-react";
import { msg, T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import * as DateTime from "effect/DateTime";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useAssetUrls } from "../assets/assetUrls";
import { selectMessageImageResources } from "../session-logic";
import { useTheme } from "../hooks/useTheme";
import { AttachmentImage } from "../components/media/AttachmentImage";
import { PierreEntryIcon } from "../components/chat/PierreEntryIcon";
import { ClubTime } from "../components/RelativeTime";

import ChatMarkdown from "../components/ChatMarkdown";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { Button } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Textarea } from "../components/ui/textarea";
import {
  clubLearnEnvironment,
  notifyAgentMemoryChanged,
  useAgentMemoryRevision,
} from "../state/clubLearn";
import {
  useProjects,
  useServerConfigs,
  useThreadHistory,
  useThreadProjection,
} from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { m } from "../i18n/messages";
import { findClubAgentProject } from "./clubAgentWorkspace";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export function ClubAgentFiles({
  agentId,
  agent,
  threadRef,
  onRevealMessage,
}: {
  agentId: string;
  agent: ClubAgent;
  threadRef: ScopedThreadRef;
  onRevealMessage: (messageId: MessageId) => void;
}) {
  const gt = useGT();
  const scratchWorkspaceRoot = useServerConfigs().get(
    threadRef.environmentId,
  )?.scratchWorkspaceRoot;
  const allProjects = useProjects();
  const project = findClubAgentProject(
    allProjects,
    threadRef.environmentId,
    agent.defaultProjectId,
    scratchWorkspaceRoot,
  );
  const memoryRevision = useAgentMemoryRevision(threadRef.environmentId, agentId);
  const canReadMemory = useAtomValue(
    clubLearnEnvironment.getAgentMemory.permissionAtom(threadRef.environmentId),
  );
  const getAgentMemory = useAtomCommand(clubLearnEnvironment.getAgentMemory, {
    reportFailure: false,
    reportDefect: false,
  });
  const projection = useThreadProjection(threadRef)?.projection;
  const history = useThreadHistory(threadRef);
  const canEditMemory = useAtomValue(
    clubLearnEnvironment.putAgentMemory.permissionAtom(threadRef.environmentId),
  );
  const putAgentMemory = useAtomCommand(clubLearnEnvironment.putAgentMemory, {
    reportFailure: false,
    reportDefect: false,
  });
  const load = useAtomCommand(threadEnvironment.loadEarlierHistory, { reportFailure: true });
  const [count, setCount] = useState(5);
  const [selected, setSelected] = useState<ChatAttachment | null>(null);
  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [editingVersion, setEditingVersion] = useState(0);
  const [memorySaveError, setMemorySaveError] = useState<string | null>(null);
  const [savingMemory, setSavingMemory] = useState(false);
  const memoryFetchKey = canReadMemory
    ? `${threadRef.environmentId}:${agentId}:${memoryRevision}`
    : "";
  const [memoryState, setMemoryState] = useState<{
    readonly key: string;
    readonly memory: ClubMemory | null;
    readonly error: string | null;
  }>({ key: "", memory: null, error: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 进入 Agent 档案或确认卡片写入 Agent 记忆后拉取最新内容。
  useEffect(() => {
    if (!memoryFetchKey) return;
    let active = true;
    void getAgentMemory({
      environmentId: threadRef.environmentId,
      input: { agentId },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setMemoryState({ key: memoryFetchKey, memory: result.value.memory, error: null });
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setMemoryState((prev) => ({
          key: memoryFetchKey,
          memory: prev.memory,
          error: failure instanceof Error ? failure.message : String(failure),
        }));
      }
    });
    return () => {
      active = false;
    };
  }, [agentId, getAgentMemory, memoryFetchKey, threadRef.environmentId]);

  const currentMemory = memoryState.memory;
  const memoryError = memoryState.error;

  const startEditMemory = () => {
    setMemoryDraft(currentMemory?.content ?? "");
    setEditingVersion(currentMemory?.version ?? 0);
    setMemorySaveError(null);
    setEditingMemory(true);
  };
  const saveMemory = async () => {
    if (savingMemory) return;
    if (utf8Bytes(memoryDraft) > CLUB_PRIVATE_MEMORY_MAX_BYTES) {
      setMemorySaveError(
        m(
          msg("Content exceeds the {limit} KB limit", {
            limit: Math.round(CLUB_PRIVATE_MEMORY_MAX_BYTES / 1024),
          }),
        ),
      );
      return;
    }
    setSavingMemory(true);
    setMemorySaveError(null);
    const result = await putAgentMemory({
      environmentId: threadRef.environmentId,
      input: {
        agentId,
        content: memoryDraft,
        expectedVersion: editingVersion,
      },
    }).finally(() => setSavingMemory(false));
    if (result._tag === "Success") {
      setMemoryState({ key: memoryFetchKey, memory: result.value.memory, error: null });
      setEditingMemory(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setMemorySaveError(failure instanceof Error ? failure.message : String(failure));
      notifyAgentMemoryChanged(threadRef.environmentId, agentId);
    }
  };
  const attachments = (projection?.messages ?? []).toReversed().flatMap((message) =>
    message.attachments.map((attachment) => ({
      messageId: message.id,
      createdAt: DateTime.formatIso(message.createdAt),
      attachment,
    })),
  );
  const more = attachments.length > count || history.hasMoreHistory;
  const next = () => {
    setCount((value) => value + 5);
    if (attachments.length <= count && history.hasMoreHistory)
      void load({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
  };
  if (selected)
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-club-profile-file-preview="">
        <div className="p-2">
          <Button variant="ghost" size="sm" onClick={() => setSelected(null)}>
            <ArrowLeftIcon className="size-4 shrink-0" aria-hidden="true" />
            <T>Files</T>
          </Button>
        </div>
        <AttachmentFilePreview
          name={selected.name}
          mimeType={selected.mimeType}
          sizeBytes={selected.sizeBytes}
          asset={{ environmentId: threadRef.environmentId, attachmentId: selected.id }}
          threadRef={threadRef}
        />
      </div>
    );
  const usedKb = (utf8Bytes(currentMemory?.content ?? "") / 1024).toFixed(1);
  const maxKb = Math.round(CLUB_PRIVATE_MEMORY_MAX_BYTES / 1024);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5" data-club-profile-files="">
      <details open className="group">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 py-1.5 -mx-2 text-sm font-medium text-foreground transition-colors hover:bg-secondary [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90"
            aria-hidden="true"
          />
          <span>
            <T>Agent memory</T>
          </span>
          {currentMemory && currentMemory.content.trim().length > 0 ? (
            <span className="text-xs font-normal text-muted-foreground">
              {usedKb} / {maxKb} KB
            </span>
          ) : null}
          {canEditMemory && !editingMemory && currentMemory !== null ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              className="ml-auto"
              onClick={(event) => {
                event.preventDefault();
                startEditMemory();
              }}
            >
              <PencilIcon className="size-3 shrink-0" aria-hidden="true" />
              <T>Edit</T>
            </Button>
          ) : null}
        </summary>
        <div className="mt-3 text-sm">
          {editingMemory ? (
            <div className="flex flex-col gap-2">
              <Textarea
                value={memoryDraft}
                onChange={(event) => setMemoryDraft(event.target.value)}
                rows={10}
                placeholder={gt(
                  "Record this Agent’s personality, specific experience, and practices that carry across conversations (Markdown)",
                )}
                aria-label={gt("Edit Agent memory")}
              />
              {memorySaveError ? (
                <p role="alert" className="text-xs text-destructive">
                  {memorySaveError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {(utf8Bytes(memoryDraft) / 1024).toFixed(1)} / {maxKb} KB
                </span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={savingMemory}
                    onClick={() => setEditingMemory(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={savingMemory}
                    onClick={() => void saveMemory()}
                  >
                    <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
                    {savingMemory ? gt("Saving…", { $context: "saving agent memory" }) : gt("Save")}
                  </Button>
                </div>
              </div>
            </div>
          ) : !canReadMemory ? (
            <p className="text-muted-foreground">
              <T>This connection can’t view Agent memory</T>
            </p>
          ) : memoryError ? (
            <p role="alert" className="text-xs text-destructive">
              {memoryError}
            </p>
          ) : currentMemory === null ? (
            <p className="text-muted-foreground">
              {gt("Loading…", { $context: "reading agent memory or files" })}
            </p>
          ) : !currentMemory.content.trim() ? (
            <p className="text-muted-foreground">
              <T>No Agent memory yet</T>
            </p>
          ) : (
            <ChatMarkdown
              text={currentMemory.content}
              cwd={project?.workspaceRoot}
              threadRef={threadRef}
            />
          )}
        </div>
      </details>
      <h3 className="mb-2 mt-5 text-sm font-medium">
        <T>Direct message files</T>
      </h3>
      {attachments.slice(0, count).map(({ messageId, createdAt, attachment }) => (
        <ClubAgentFileRow
          key={`${messageId}:${attachment.id}`}
          attachment={attachment}
          createdAt={createdAt}
          threadRef={threadRef}
          onOpen={() => setSelected(attachment)}
          onReveal={() => onRevealMessage(messageId)}
        />
      ))}
      {!attachments.length ? (
        <p className="py-3 text-sm text-muted-foreground">
          {projection
            ? gt("No shared files yet")
            : gt("Loading…", { $context: "reading agent memory or files" })}
        </p>
      ) : null}
      {more ? (
        <Button variant="ghost" size="sm" disabled={history.loading} onClick={next}>
          <T>More files</T>
        </Button>
      ) : null}
    </div>
  );
}

function ClubAgentFileRow({
  attachment,
  createdAt,
  threadRef,
  onOpen,
  onReveal,
}: {
  attachment: ChatAttachment;
  createdAt: string;
  threadRef: ScopedThreadRef;
  onOpen: () => void;
  onReveal: () => void;
}) {
  const gt = useGT();
  const [url] = useAssetUrls(threadRef.environmentId, selectMessageImageResources([attachment]));
  const { resolvedTheme } = useTheme();
  return (
    <div className="club-profile-file-row">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        {attachment.type === "image" && url ? (
          <AttachmentImage
            name={attachment.name}
            mimeType={attachment.mimeType}
            src={url}
            alt=""
            className="size-12 shrink-0 rounded-lg object-cover"
          />
        ) : (
          <span className="flex size-12 shrink-0 items-center justify-center">
            <PierreEntryIcon pathValue={attachment.name} kind="file" theme={resolvedTheme} />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <strong className="flex min-w-0 text-sm font-medium">
            <MiddleTruncate value={attachment.name} kind="filename" />
          </strong>
          <span className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            <span>{formatAttachmentSize(attachment.sizeBytes)}</span>
            <ClubTime timestamp={createdAt} format="separator" />
          </span>
        </span>
      </button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt("View the original message for {name}", { name: attachment.name })}
        onClick={onReveal}
      >
        <LocateIcon className="size-4" />
      </Button>
    </div>
  );
}
