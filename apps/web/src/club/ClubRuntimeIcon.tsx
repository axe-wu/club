import type { ProviderDriverKind } from "@t3tools/contracts";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";

export function ClubRuntimeIcon({
  driverKind,
  displayName,
  acpRegistryAgentId,
  acpRegistryIconUrl,
}: {
  driverKind: ProviderDriverKind;
  displayName: string;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
}) {
  return (
    <span role="img" aria-label={displayName} data-club-runtime={driverKind}>
      <ProviderInstanceIcon
        driverKind={driverKind}
        displayName={displayName}
        acpRegistryAgentId={acpRegistryAgentId}
        acpRegistryIconUrl={acpRegistryIconUrl}
        size="compact"
        className="z-auto"
      />
    </span>
  );
}
