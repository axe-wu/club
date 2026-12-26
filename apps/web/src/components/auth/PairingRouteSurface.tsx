import {
  isLoopbackHostname,
  readPrimaryEnvironmentTarget,
} from "../../environments/primary/target";
import { Alert, AlertDescription } from "../ui/alert";
import { msg, T, useGT } from "gt-react";
import { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

import {
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
} from "../../environments/primary";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { m } from "../../i18n/messages";

export function PairingPendingSurface() {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt("Pairing with this environment")}
        description={gt("Validating the pairing link and preparing your session.")}
      />
    </StandalonePage>
  );
}

export function PairingRouteSurface({
  initialErrorMessage,
  onAuthenticated,
}: {
  initialErrorMessage?: string;
  onAuthenticated: () => void;
}) {
  const gt = useGT();
  const [autoPairToken] = useState(peekPairingTokenFromUrl);
  const [errorMessage, setErrorMessage] = useState(initialErrorMessage ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoSubmitAttemptedRef = useRef(false);

  const submitCredential = async (nextCredential: string) => {
    setIsSubmitting(true);
    setErrorMessage("");

    const submitError = await submitServerAuthCredential(nextCredential).then(
      () => null,
      (error) => errorMessageFromUnknown(error),
    );

    setIsSubmitting(false);

    if (submitError) {
      setErrorMessage(submitError);
      return;
    }

    startTransition(() => {
      onAuthenticated();
    });
  };

  const autoSubmit = useEffectEvent((token: string) => {
    void submitCredential(token);
  });

  const receive = useEffectEvent(() => {
    if (window.location.pathname !== "/pair" || isSubmitting) return;
    const token = peekPairingTokenFromUrl();
    if (!token) return;
    stripPairingTokenFromUrl();
    void submitCredential(token);
  });

  // A preview can reach /pair before the dev runner supplies the URL fragment.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- accept same-document dev pairing links through the normal credential exchange
  useEffect(() => {
    if (
      !import.meta.env.DEV ||
      !isLoopbackHostname(window.location.hostname) ||
      readPrimaryEnvironmentTarget()?.source !== "window-origin"
    )
      return;
    const onHashChange = () => receive();
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- strips the pairing token from the URL and submits it once when the route carries one
  useEffect(() => {
    if (!autoPairToken || autoSubmitAttemptedRef.current) {
      return;
    }

    autoSubmitAttemptedRef.current = true;
    stripPairingTokenFromUrl();
    autoSubmit(autoPairToken);
  }, [autoPairToken]);

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt("No computer connected")}
        description={gt("Open Club on your desktop and sign in with the same account.")}
      />
      {errorMessage ? (
        <Alert variant="error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      <Button
        disabled={isSubmitting}
        onClick={() => window.location.reload()}
        size="sm"
        variant="outline"
      >
        <T>Reload app</T>
      </Button>
    </StandalonePage>
  );
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return m(msg("Authentication failed."));
}
