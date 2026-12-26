import type { ConnectionDiagnosis } from "@t3tools/client-runtime/connection";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

// The diagnosis and status already arrive in the UI language; Club only swaps upstream brand names.
function replaceBrandTerms(text: string, resolve: MessageResolver): string {
  return text
    .replaceAll("T3 Connect", "Club Hub")
    .replaceAll("T3 Code", "Club")
    .replaceAll("t3 connect status", resolve(msg("Club connection status")));
}

function translateHopLabel(
  hop: ConnectionDiagnosis["hops"][number],
  hostLabel: string,
  resolve: MessageResolver,
): string {
  const host = hostLabel.trim() || resolve(msg("This machine", { $context: "connection hop" }));
  switch (hop.hop) {
    case "device":
      return resolve(msg("This device", { $context: "Club connection hop" }));
    case "relay":
      return resolve(msg("Club Hub relay"));
    case "tunnel":
      return resolve(msg("{host} remote tunnel", { host }));
    case "server":
      return resolve(msg("Club on {host}", { host, $context: "Club connection hop" }));
    default:
      return replaceBrandTerms(hop.label, resolve);
  }
}

export function localizeClubDiagnosis(
  diagnosis: ConnectionDiagnosis,
  hostLabel: string,
  resolve: MessageResolver = m,
): ConnectionDiagnosis {
  return {
    ...diagnosis,
    headline: replaceBrandTerms(diagnosis.headline, resolve),
    hops: diagnosis.hops.map((hop) => ({
      ...hop,
      label: translateHopLabel(hop, hostLabel, resolve),
    })),
    steps: diagnosis.steps.map((step) => replaceBrandTerms(step, resolve)),
  };
}

export function localizeClubConnectionText(text: string, resolve: MessageResolver = m): string {
  return replaceBrandTerms(text, resolve);
}

export function localizeClubConnectionStatus(
  status: string | null,
  resolve: MessageResolver = m,
): string | null {
  if (status === null) return null;
  return replaceBrandTerms(status, resolve);
}

export function formatClubRetryingAttempt(attempt: number, resolve: MessageResolver = m): string {
  return resolve(msg("Retrying · attempt {attempt}", { attempt }));
}
