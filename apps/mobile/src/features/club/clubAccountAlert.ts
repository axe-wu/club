import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";

export function presentClubAuthOutcome(outcome: {
  readonly ok: boolean;
  readonly message: string | null;
}): void {
  if (!outcome.message) return;
  const title = outcome.ok ? m(msg("Signed in to Club")) : m(msg("Club sign-in failed"));
  const { message } = outcome;
  Dialog.alert(title, message);
}
