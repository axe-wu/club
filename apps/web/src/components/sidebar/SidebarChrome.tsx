import { T, msg, useMessages } from "gt-react";
import { ArrowLeftIcon, SearchIcon } from "lucide-react";
import { memo } from "react";
import { useLocation } from "@tanstack/react-router";

import { ClubAccountMenu } from "../../club/ClubAccountMenu";
import { isElectron } from "../../env";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  resolveEnvironmentIdentificationPillLabel,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  taskMode = false,
  membersMode = false,
  zoomMode = false,
  zoomSearchOpen = false,
  onToggleZoomSearch,
}: {
  isElectron: boolean;
  taskMode?: boolean;
  membersMode?: boolean;
  zoomMode?: boolean;
  zoomSearchOpen?: boolean;
  onToggleZoomSearch?: () => void;
}) {
  const resolveText = useMessages();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      data-club-sidebar-chrome=""
      className={cn(
        "relative flex h-10 shrink-0 flex-row items-center gap-2 px-4",
        isElectron && "drag-region",
      )}
    >
      <div className="relative z-10 flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant="ghost"
          className="relative top-auto translate-y-0"
          aria-label={resolveText(msg("Toggle main sidebar"))}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        {zoomMode ? (
          <span className="text-base font-semibold text-foreground">
            {taskMode
              ? resolveText(msg("Tasks"))
              : membersMode
                ? resolveText(msg("Members"))
                : resolveText(msg("Messages"))}
          </span>
        ) : (
          <>
            <span className="text-base font-semibold text-foreground">club</span>
            <span className="text-sm text-secondary-label">
              {taskMode
                ? resolveText(msg("› Tasks"))
                : membersMode
                  ? resolveText(msg("› Members"))
                  : resolveText(msg("› Messages"))}
            </span>
          </>
        )}
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      {zoomMode && onToggleZoomSearch ? (
        <Button
          type="button"
          size="icon-xs"
          variant={zoomSearchOpen ? "secondary" : "ghost-muted"}
          aria-label={resolveText(msg("Search"))}
          aria-pressed={zoomSearchOpen}
          onClick={onToggleZoomSearch}
          className="relative z-10 shrink-0 [-webkit-app-region:no-drag]"
        >
          <SearchIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
});

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    <SidebarMenu className="flex-row items-center">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : null}
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill progressOnly={isElectron} />
      {isElectron && isMobile ? <ClubAccountMenu onNavigate={closeMobileSidebar} /> : null}
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <SidebarFooter>
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarUtilityMenu />
    </SidebarFooter>
  );
});
