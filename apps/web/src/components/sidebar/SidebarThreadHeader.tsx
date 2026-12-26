import { T, msg, useMessages } from "gt-react";
import { BotIcon, HashIcon, MessageSquareIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useState,
} from "react";

import { cn } from "~/lib/utils";
import {
  ClubAddAgentDialog,
  ClubAddChannelDialog,
  ClubDirectMessageDialog,
} from "../../club/ClubConversationDialogs";
import { useClubHubHasSession } from "../../club/clubHubStore";
import { ClubZoomProjectPicker } from "../../club/ClubZoomProjectPicker";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export interface SidebarThreadHeaderProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
  taskMode?: boolean;
  membersMode?: boolean;
  zoomMode?: boolean;
  zoomSearchOpen?: boolean;
  onCloseZoomSearch?: () => void;
}

export function SidebarThreadHeader({
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
  taskMode = false,
  membersMode = false,
  zoomMode = false,
  zoomSearchOpen = false,
  onCloseZoomSearch,
}: SidebarThreadHeaderProps) {
  const m = useMessages();
  const hasHubSession = useClubHubHasSession();
  const [addDialog, setAddDialog] = useState<"agent" | "dm" | "channel" | null>(null);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const showZoomPicker = zoomMode && !zoomSearchOpen && !isSearching;

  return (
    <>
      <div className="club-sidebar-header flex items-center">
        {showZoomPicker ? (
          <ClubZoomProjectPicker />
        ) : (
          <div className="club-sidebar-search">
            <SearchIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
            <SidebarInput
              ref={searchInputRef}
              nativeInput
              type="search"
              value={searchQuery}
              onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && zoomMode && !isSearching && onCloseZoomSearch) {
                  event.preventDefault();
                  onCloseZoomSearch();
                  return;
                }
                onSearchKeyDown(event);
              }}
              placeholder={
                taskMode
                  ? zoomMode
                    ? m(msg("Search tasks"))
                    : m(msg("Search tasks, members, or groups"))
                  : membersMode
                    ? m(msg("Search members or agents"))
                    : m(msg("Search"))
              }
              aria-label={
                taskMode
                  ? m(msg("Search tasks"))
                  : membersMode
                    ? m(msg("Search members"))
                    : m(msg("Search conversations"))
              }
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={resultsVisible}
              aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
              aria-activedescendant={
                activeResultExists
                  ? `sidebar-thread-search-result-${activeSearchResultIndex}`
                  : undefined
              }
              className="min-w-0 flex-1"
            />
            {isSearching || (zoomMode && zoomSearchOpen) ? (
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-muted"
                className="shrink-0"
                aria-label={m(msg("Clear search"))}
                onClick={() => {
                  if (isSearching) {
                    onClearSearch();
                    if (!zoomMode) searchInputRef.current?.focus();
                  } else {
                    onCloseZoomSearch?.();
                  }
                }}
              >
                <XIcon className="size-3" />
              </Button>
            ) : null}
          </div>
        )}
        {!taskMode ? (
          <div className="club-sidebar-add">
            <Menu>
              <MenuTrigger
                render={
                  <SidebarHeaderIconButton
                    label={m(
                      msg("New", {
                        $context: "menu that creates an agent, direct message, or group",
                      }),
                    )}
                    className="size-full"
                  />
                }
              >
                <PlusIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => setAddDialog("agent")}>
                  <BotIcon className="size-4" />
                  <T>Add agent</T>
                </MenuItem>
                {hasHubSession && !zoomMode ? (
                  <MenuItem onClick={() => setAddDialog("dm")}>
                    <MessageSquareIcon className="size-4" />
                    <T>Start direct message</T>
                  </MenuItem>
                ) : null}
                <MenuItem onClick={() => setAddDialog("channel")}>
                  <HashIcon className="size-4" />
                  <T>Start group chat</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        ) : null}
      </div>
      {addDialog === "agent" ? <ClubAddAgentDialog onClose={() => setAddDialog(null)} /> : null}
      {addDialog === "dm" ? <ClubDirectMessageDialog onClose={() => setAddDialog(null)} /> : null}
      {addDialog === "channel" ? <ClubAddChannelDialog onClose={() => setAddDialog(null)} /> : null}
    </>
  );
}

function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SidebarMenuButton
            size="icon"
            type="button"
            aria-label={label}
            {...rest}
            className={cn("relative size-7 shrink-0", className)}
          />
        }
      >
        {children}
        <span
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
