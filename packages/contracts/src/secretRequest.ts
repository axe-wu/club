import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import type { OrchestrationV2ThreadShell } from "./orchestrationV2.ts";
import { SecretReference } from "./secretReference.ts";

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

/** Server stores the value under a one-use SecretRef; the thread learns only status. */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({ type: Schema.Literal("save"), secret: TrimmedNonEmptyString }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Read once through a configured secret provider; only servers advertising `secretRequestReferences` accept it. */
    Schema.Struct({ type: Schema.Literal("reference"), reference: SecretReference }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

export const PASTED_SECRET_MAX_LENGTH = 4096;

export function pastedSecretValueValid(value: string): boolean {
  return value.length <= PASTED_SECRET_MAX_LENGTH && value.trim() !== "";
}

/** Only the secure RPC carries the value. Validate its length after decoding the redacted field. */
export const SecretStorePastedInput = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
  value: Schema.RedactedFromValue(Schema.String),
});
export type SecretStorePastedInput = typeof SecretStorePastedInput.Type;

export const SecretStorePastedResult = Schema.Struct({ file: Schema.String });
export type SecretStorePastedResult = typeof SecretStorePastedResult.Type;

export function canAttachPastedSecretToThread(
  thread:
    | (Pick<OrchestrationV2ThreadShell, "id" | "club" | "lineage"> & {
        readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
        readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"] | null;
        readonly deletedAt: OrchestrationV2ThreadShell["deletedAt"] | string;
        readonly archivedAt: OrchestrationV2ThreadShell["archivedAt"] | string;
      })
    | null
    | undefined,
) {
  return (
    thread != null &&
    !thread.id.startsWith("club-hub:") &&
    thread.linkOrigin == null &&
    thread.delegatedFrom == null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.lineage.sideChat !== true &&
    thread.lineage.relationshipToParent !== "subagent" &&
    !!thread.club?.agentId &&
    (thread.club.kind === "dm" ||
      (thread.club.kind === "task" &&
        thread.club.sourceThreadId !== undefined &&
        thread.club.hubRoomId === undefined &&
        thread.club.outreach === undefined))
  );
}

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled:
    "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

const SECRET_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the secret request.",
  attachment_unavailable: "This conversation does not accept secrets.",
  invalid_value: "Enter a valid secret.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "Could not read the secret from the secret provider.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  not_a_file_request:
    'The user did not save this secret for shell use. Ask again with request_secret and delivery: "file".',
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** The secret provider a `reference_unreadable` answer named. */
    provider: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "reference_unreadable" && this.provider !== undefined) {
      return `Could not read the secret from the secret provider "${this.provider}". Unlock it and try again, or enter the value.`;
    }
    return SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
