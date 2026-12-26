import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ReactNode, RefObject } from "react";

import {
  ComposerSpeechButton,
  ComposerSpeechRecordingPill,
} from "../components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "../components/chat/VoiceInputSetup";
import { useStableCallback } from "../hooks/useStableCallback";
import { useDictationShortcut } from "../speech/useDictationShortcut";
import { useDictationSubmissionShortcut } from "../speech/useDictationSubmissionShortcut";
import { useEnvironmentSpeechInput } from "../speech/useEnvironmentSpeechInput";
import { primaryServerKeybindingsAtom } from "../state/server";

type SpeechInput = Omit<Parameters<typeof useEnvironmentSpeechInput>[0], "environmentId">;

export type RoomComposerSpeechState = ReturnType<typeof useEnvironmentSpeechInput> & {
  readonly shortcutLabel: string | null;
};

type RoomComposerSpeechProps = SpeechInput & {
  readonly formRef: RefObject<HTMLFormElement | null>;
  /** When true (side-panel task view), dictation shortcut triggers only while this form holds focus. */
  readonly focusedOnly?: boolean;
  /** Whether a key sends the message, for when dictation has frozen the editor. */
  readonly isSubmitKey: (event: KeyboardEvent) => boolean;
  readonly onSubmit: () => void;
  readonly children: (
    speech: RoomComposerSpeechState | null,
    requestSubmit: () => void,
  ) => ReactNode;
};

/** Club rooms have no thread environment; dictation cleans up on the primary one, like a new draft. */
export function RoomComposerSpeech({
  environmentId,
  children,
  ...input
}: RoomComposerSpeechProps & { readonly environmentId: EnvironmentId | null }) {
  if (environmentId === null) return children(null, input.onSubmit);
  return (
    <BoundRoomComposerSpeech {...input} environmentId={environmentId}>
      {children}
    </BoundRoomComposerSpeech>
  );
}

function BoundRoomComposerSpeech({
  environmentId,
  formRef,
  focusedOnly = false,
  isSubmitKey,
  onSubmit,
  children,
  ...input
}: RoomComposerSpeechProps & { readonly environmentId: EnvironmentId }) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const speech = useEnvironmentSpeechInput({ ...input, environmentId });
  const stableOnSubmit = useStableCallback(onSubmit);
  const shortcutLabel = useDictationShortcut({
    keybindings,
    speech,
    disabled: input.disabled ?? false,
    terminalOpen: false,
    modelPickerOpen: false,
    ...(focusedOnly ? { targetRef: formRef } : {}),
  });
  // Sending mid-dictation waits for the transcript, as in the agent composer.
  const requestSubmit = () => {
    if (speech.blocksSubmission) speech.submitAfterDictation(() => stableOnSubmit());
    else stableOnSubmit();
  };
  useDictationSubmissionShortcut({
    enabled: speech.blocksSubmission && !speech.preparing,
    formRef,
    onKeyDown: (event) => {
      if (!isSubmitKey(event)) return;
      event.preventDefault();
      requestSubmit();
    },
  });
  return children({ ...speech, shortcutLabel }, requestSubmit);
}

export function RoomComposerSpeechPreview({ speech }: { speech: RoomComposerSpeechState | null }) {
  const gt = useGT();
  if (!speech?.preview) return null;
  return (
    <div
      role="status"
      aria-label={gt("Live transcription")}
      className="mx-3 mb-3 max-h-32 overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap sm:mx-4"
    >
      <span>{speech.preview.committed}</span>
      <span className="text-muted-foreground">{speech.preview.tentative}</span>
    </div>
  );
}

/** Mirrors the agent composer: the usage trigger takes the idle mic slot when it is shown. */
export function RoomComposerSpeechControls({
  speech,
  disabled,
  usageTriggerShown,
}: {
  speech: RoomComposerSpeechState | null;
  disabled: boolean;
  usageTriggerShown: boolean;
}) {
  if (!speech) return null;
  return (
    <>
      {speech.available && (!usageTriggerShown || speech.state.phase !== "idle") ? (
        <>
          <ComposerSpeechRecordingPill
            state={speech.state}
            progress={null}
            finishShortcutLabel={speech.shortcutLabel}
            cancelShortcutLabel="Esc"
            level={speech.level}
            disabled={disabled}
            onStart={() => void speech.start()}
            onStop={() => void speech.stop()}
            onCancel={() => speech.cancel()}
            onSkipPostProcessing={() => speech.skipPostProcessing()}
          />
          <ComposerSpeechButton
            state={speech.state}
            shortcutLabel={speech.shortcutLabel}
            disabled={disabled}
            onStart={() => void speech.start()}
          />
        </>
      ) : null}
      <VoiceInputSetup
        environmentId={speech.transcriptionEnvironmentId}
        open={speech.setup.open}
        step={speech.setup.step}
        status={speech.status}
        model={speech.setup.model}
        language={speech.setup.language}
        downloading={speech.setup.downloading}
        error={speech.setup.error}
        onOpenChange={speech.setup.setOpen}
        onRetryCatalog={speech.setup.retryCatalog}
        onDownload={() => void speech.setup.download()}
        onCancelDownload={() => void speech.setup.cancelDownload()}
        onStartRecording={() => void speech.setup.startRecording()}
      />
    </>
  );
}
