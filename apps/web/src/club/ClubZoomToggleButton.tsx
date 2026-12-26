import { msg, useMessages } from "gt-react";

import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useClubHubHasSession } from "./clubHubStore";
import { toggleClubZoomMode, useClubZoomMode } from "./clubZoomMode";

function ZoomFocusHeadIcon({ active }: { readonly active: boolean }) {
  return (
    <svg
      className="text-current"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 15v-2a10 9.4 0 0 1 20 0v2" />
      <path
        fill={active ? "currentColor" : "none"}
        d="M6 12H4.5A2.5 2.5 0 0 0 2 14.5v3.4a2.5 2.5 0 0 0 2.5 2.5H6zM18 12h1.5a2.5 2.5 0 0 1 2.5 2.5v3.4a2.5 2.5 0 0 1-2.5 2.5H18z"
      />
      {active ? (
        <path
          fill="currentColor"
          stroke="none"
          d="M8.3 12.6a3.7 4.4 0 1 1 7.4 0v3.1c0 3.2-2.1 5.6-3.7 5.6s-3.7-2.4-3.7-5.6z"
        />
      ) : (
        <path d="M9 18.6q3 3.6 6 0" />
      )}
    </svg>
  );
}

export function ClubZoomToggleButton() {
  const m = useMessages();
  const hasHubSession = useClubHubHasSession();
  const zoomMode = useClubZoomMode();
  if (!hasHubSession) return null;
  const label = zoomMode.enabled ? m(msg("Exit Zoom focus mode")) : m(msg("Enter Zoom focus mode"));

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-pressed={zoomMode.enabled}
            data-club-zoom-toggle={zoomMode.enabled ? "on" : "off"}
            className="[-webkit-app-region:no-drag]"
            onClick={(event) =>
              toggleClubZoomMode(
                event.detail > 0
                  ? { x: event.clientX / window.innerWidth, y: event.clientY / window.innerHeight }
                  : undefined,
              )
            }
          />
        }
      >
        <ZoomFocusHeadIcon active={zoomMode.enabled} />
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        {zoomMode.enabled ? m(msg("Zoom mode on · Click to exit")) : m(msg("Zoom focus mode"))}
      </TooltipPopup>
    </Tooltip>
  );
}
