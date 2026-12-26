import type {
  ClubForwardMessageEntry,
  ClubForwardMessagesPayload,
} from "@t3tools/client-runtime/club-forward";
import { Atom } from "effect/reactivity";
import { appAtomRegistry } from "../../state/atom-registry";
import { getCurrentClubSession } from "./clubAccountAuth";

export const pendingMessageForward = Atom.make<{
  owner: string;
  payload: ClubForwardMessagesPayload;
} | null>(null);
export function forwardClubMessage(entry: ClubForwardMessageEntry, sourceRoomId?: string) {
  const owner = getCurrentClubSession()?.user.id;
  if (!owner) return;
  appAtomRegistry.set(pendingMessageForward, {
    owner,
    payload: {
      kind: "messages",
      mode: "single",
      messages: [entry],
      sourceRoomId,
    },
  });
}
