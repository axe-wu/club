import { msg, useGT } from "gt-react";
import { useRef } from "react";

import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ANCHORED_COPY_TOAST_TIMEOUT_MS } from "../ui/anchoredCopyToast";
import { InlineButton } from "../ui/button";
import { anchoredToastManager, stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function AboutVersionTitle({
  version = APP_VERSION,
  label,
  copyLabel,
  onVersionClick,
}: {
  version?: string;
  label?: string;
  copyLabel?: string;
  onVersionClick?: () => void;
} = {}) {
  const gt = useGT();
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const versionLabel = label ?? gt("Version");
  const copyVersionLabel = copyLabel ?? gt("Copy version");
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onCopy: () => {
      if (!copyButtonRef.current) return;
      anchoredToastManager.add({
        type: "success",
        timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
        positionerProps: { anchor: copyButtonRef.current },
        title: gt("Copied"),
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy version"),
          description: error.message,
        }),
      );
    },
  });

  return (
    <span className="inline-flex items-baseline gap-2">
      <span>{versionLabel}</span>
      <code className="text-2xs font-medium">
        <Tooltip>
          <TooltipTrigger
            render={
              <InlineButton
                ref={copyButtonRef}
                tone="muted"
                aria-label={
                  copyLabel ? `${copyLabel} ${version}` : gt("Copy version {version}", { version })
                }
                onClick={() => {
                  copyToClipboard(version, undefined);
                  onVersionClick?.();
                }}
              >
                {version}
              </InlineButton>
            }
          />
          <TooltipPopup>{copyVersionLabel}</TooltipPopup>
        </Tooltip>
      </code>
    </span>
  );
}
