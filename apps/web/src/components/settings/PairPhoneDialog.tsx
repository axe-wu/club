import { useRef, useState } from "react";
import { type AuthPairingCredentialResult, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { authEnvironment } from "~/state/auth";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { describeConnectDeviceClient } from "./ConnectionsSettings.logic";

export function PairPhoneDialog({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [pairing, setPairing] = useState<{
    link: AuthPairingCredentialResult;
    endpoint: string;
  } | null>(null);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const issue = useAtomCommand(authEnvironment.createPairingCredential, { reportFailure: false });
  const revoke = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const remove = useAtomCommand(authEnvironment.revokeConnectDevice, { reportFailure: false });
  const access = useEnvironmentQuery(authEnvironment.accessChanges({ environmentId, input: null }));
  const devices =
    access.data?.type === "snapshot" ? (access.data.payload.connectDevices ?? []) : [];

  const close = () => {
    generation.current++;
    if (pairing) void revoke({ environmentId, input: { id: pairing.link.id } });
    setPairing(null);
    setOpen(false);
  };
  async function showCode() {
    const request = ++generation.current;
    setOpen(true);
    setError("");
    try {
      const endpoints = await window.desktopBridge!.getAdvertisedEndpoints();
      const lan = endpoints.find(
        (entry) => entry.reachability === "lan" && entry.status === "available",
      );
      if (!lan) {
        setError(gt("No local network found. Connect both devices to the same Wi-Fi."));
        return;
      }
      const result = await issue({
        environmentId,
        input: { label: gt("Pair phone"), purpose: "club-phone" },
      });
      if (result._tag !== "Success") throw new Error();
      if (generation.current !== request) {
        void revoke({ environmentId, input: { id: result.value.id } });
        return;
      }
      setPairing({ link: result.value, endpoint: lan.httpBaseUrl });
    } catch {
      if (generation.current === request)
        setError(gt("Couldn't create a pairing code. Try again."));
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => void showCode()}>
        {gt("Pair phone")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{gt("Pair phone")}</DialogTitle>
            <DialogDescription>
              {gt("Use Club on the same Wi-Fi to scan. Approve only if the codes match.")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col items-center gap-3">
              {pairing && (
                <>
                  <QRCodeSvg
                    value={
                      new URL(
                        "/pair#token=" + encodeURIComponent(pairing.link.credential),
                        pairing.endpoint,
                      ).href
                    }
                    size={192}
                    marginSize={4}
                    title={gt("Scan with Club")}
                  />
                  <code className="select-all text-sm">{pairing.endpoint}</code>
                  <code className="select-all text-lg tracking-wider">
                    {pairing.link.credential}
                  </code>
                  <span className="text-sm text-muted-foreground">
                    {gt("Expires at {time}", {
                      time: new Date(pairing.link.expiresAt.epochMilliseconds).toLocaleTimeString(),
                    })}
                  </span>
                </>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {devices.map((device) => (
                <div
                  key={device.proofKeyThumbprint}
                  className="flex items-center justify-between gap-2 w-full text-sm"
                >
                  <span className="break-all">
                    {describeConnectDeviceClient(device)} · {device.verificationCode}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      const result = await remove({
                        environmentId,
                        input: { proofKeyThumbprint: device.proofKeyThumbprint },
                      });
                      if (result._tag !== "Success" || !result.value.revoked)
                        setError(gt("Couldn't remove the device."));
                    }}
                  >
                    {gt("Remove")}
                  </Button>
                </div>
              ))}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
