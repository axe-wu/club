import type {
  QuickComposerAgentAction,
  QuickComposerAttachmentInput,
  QuickComposerTarget,
} from "@t3tools/contracts";

import type { QuickComposerDraftState } from "./quickComposerState.ts";

export interface QuickComposerStrings {
  readonly title: string;
  readonly placeholderDm: string;
  readonly placeholderTask: string;
  readonly placeholderEmpty: string;
  readonly sendDm: string;
  readonly sendTask: string;
  readonly modeDm: string;
  readonly modeTask: string;
  readonly targetNotReady: string;
  readonly noAvailableTargets: string;
  readonly attachFiles: string;
  readonly snapCapture: string;
  readonly dropFilesHint: string;
  readonly removeAttachment: string;
  readonly clearDraft: string;
  readonly reauthorizeScreen: string;
  readonly openSystemSettings: string;
  readonly restartClub: string;
  readonly dismissNotice: string;
  readonly hintSwitchTarget: string;
  readonly hintSend: string;
  readonly targetSelectorAriaLabel: string;
  readonly retryHint: string;
  readonly errorSendFailed: string;
  readonly errorMaxAttachments: string;
  readonly errorAttachmentTooLarge: string;
  readonly errorReadPastedImage: string;
  readonly errorAttachDroppedFiles: string;
  readonly errorAttachFiles: string;
}

export interface QuickComposerWindowSnapshot {
  readonly dark: boolean;
  readonly platform: string;
  readonly strings: QuickComposerStrings;
  readonly targets: ReadonlyArray<QuickComposerTarget>;
  readonly selectedTargetKey: string | null;
  readonly agentAction: QuickComposerAgentAction;
  readonly draft: QuickComposerDraftState;
  readonly snapActive?: boolean;
  readonly focusNonce: number;
}

export interface QuickComposerSubmitInput {
  readonly targetKey: string;
  readonly agentAction: QuickComposerAgentAction;
  readonly text: string;
  readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
}

export interface QuickComposerDraftUpdate {
  readonly text: string;
  readonly targetKey: string | null;
  readonly agentAction: QuickComposerAgentAction;
  readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
}

export interface QuickComposerInspectFilesResult {
  readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
  readonly warning: string | null;
}

export interface QuickComposerPreloadBridge {
  readonly getSnapshot: () => Promise<QuickComposerWindowSnapshot>;
  readonly onSnapshot: (listener: (snapshot: QuickComposerWindowSnapshot) => void) => () => void;
  readonly submit: (
    input: QuickComposerSubmitInput,
  ) => Promise<{ readonly accepted: boolean; readonly error?: string }>;
  readonly updateDraft: (draft: QuickComposerDraftUpdate) => void;
  readonly clearError: () => void;
  readonly hide: () => void;
  readonly resize: (height: number) => void;
  readonly pickFiles: () => Promise<QuickComposerInspectFilesResult>;
  readonly startSnap: () => Promise<void>;
  readonly reauthorizeScreen?: () => Promise<void>;
  readonly openScreenSettings?: () => Promise<void>;
  readonly relaunchApp?: () => Promise<void>;
}
