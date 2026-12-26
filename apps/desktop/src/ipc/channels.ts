export const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
export const TO_LOCAL_BACKEND_PATH_CHANNEL = "desktop:to-local-backend-path";
export const SET_NOTIFICATION_BADGE_CHANNEL = "desktop:set-notification-badge";
export const BOUNCE_DOCK_CHANNEL = "desktop:bounce-dock";
export const PICK_PROJECT_FAVICON_CHANNEL = "desktop:pick-project-favicon";
export const PICK_THEME_FILES_CHANNEL = "desktop:pick-theme-files";
export const SET_THEME_CHANNEL = "desktop:set-theme";
export const CONTEXT_MENU_CHANNEL = "desktop:context-menu";
export const OPEN_EXTERNAL_CHANNEL = "desktop:open-external";
export const READ_MEDIA_CHANNEL = "desktop:read-media";
export const OPEN_SYSTEM_SETTINGS_CHANNEL = "desktop:open-system-settings";
export const PROBE_REMOTE_EDITORS_CHANNEL = "desktop:probe-remote-editors";
export const MENU_ACTION_CHANNEL = "desktop:menu-action";
export const PASTE_AS_TEXT_CHANNEL = "desktop:paste-as-text";
export const REVEAL_WINDOW_CHANNEL = "desktop:reveal-window";
export const CAPTURE_WINDOW_SNAPSHOT_CHANNEL = "desktop:capture-window-snapshot";
export const SNAP_SHOT_EVENT_CHANNEL = "desktop:snap-shot-event";
export const WEB_LINK_OPEN_CHANNEL = "desktop:web-link-open";
export const WEB_LINK_READY_CHANNEL = "desktop:web-link-ready";
export const QUIT_SHORTCUT_CHANNEL = "desktop:quit-shortcut";
export const SYSTEM_RESUME_CHANNEL = "desktop:system-resume";
export const TRACKPAD_SCROLL_BEGIN_CHANNEL = "desktop:trackpad-scroll-begin";
export const TRACKPAD_SCROLL_END_CHANNEL = "desktop:trackpad-scroll-end";
export const GET_WINDOW_FULLSCREEN_STATE_CHANNEL = "desktop:get-window-fullscreen-state";
export const WINDOW_FULLSCREEN_STATE_CHANNEL = "desktop:window-fullscreen-state";
export const SYNC_HTML_FULLSCREEN_CHANNEL = "desktop:sync-html-fullscreen";
export const DESKTOP_APP_ACTIVATION_READY_CHANNEL = "desktop:app-activation-ready";
export const DESKTOP_APP_ACTIVATION_COMPLETE_CHANNEL = "desktop:app-activation-complete";
export const DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL = "desktop:app-activation-request";
export const UPDATE_STATE_CHANNEL = "desktop:update-state";
export const UPDATE_GET_STATE_CHANNEL = "desktop:update-get-state";
export const UPDATE_SET_CHANNEL_CHANNEL = "desktop:update-set-channel";
export const UPDATE_DOWNLOAD_CHANNEL = "desktop:update-download";
export const UPDATE_INSTALL_CHANNEL = "desktop:update-install";
export const UPDATE_CHECK_CHANNEL = "desktop:update-check";
export const CLI_COMMAND_GET_STATE_CHANNEL = "desktop:cli-command-get-state";
export const CLI_COMMAND_INSTALL_CHANNEL = "desktop:cli-command-install";
export const CLI_COMMAND_UNINSTALL_CHANNEL = "desktop:cli-command-uninstall";
export const CLI_COMMAND_ADD_TO_PATH_CHANNEL = "desktop:cli-command-add-to-path";
export const GET_APP_BRANDING_CHANNEL = "desktop:get-app-branding";
export const GET_RELAY_TELEMETRY_ENABLED_CHANNEL = "desktop:get-relay-telemetry-enabled";
export const GET_SYSTEM_LOCALE_CHANNEL = "desktop:get-system-locale";
export const GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL = "desktop:get-preferred-system-languages";
export const GET_PRIMARY_PASTE_ENABLED_CHANNEL = "desktop:get-primary-paste-enabled";
export const GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL = "desktop:get-local-environment-bootstraps";
export const GET_PRIMARY_BACKEND_STARTUP_STATE_CHANNEL =
  "desktop:get-primary-backend-startup-state";
export const PRIMARY_BACKEND_STARTUP_STATE_CHANGED_CHANNEL =
  "desktop:primary-backend-startup-state-changed";
export const GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL = "desktop:get-local-environment-enabled";
export const SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL = "desktop:set-local-environment-enabled";
export const GET_HOST_ENVIRONMENT_ID_CHANNEL = "desktop:get-host-environment-id";
export const GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL =
  "desktop:get-local-environment-bearer-token";
export const GET_CLIENT_SETTINGS_CHANNEL = "desktop:get-client-settings";
export const SET_CLIENT_SETTINGS_CHANNEL = "desktop:set-client-settings";
export const SETUP_SNAP_SHOT_CHANNEL = "desktop:setup-snap-shot";
export const PREVIEW_SNAP_SHOT_CONFIG_CHANNEL = "desktop:preview-snap-shot-config";
export const APPLY_SNAP_SHOT_CONFIG_CHANNEL = "desktop:apply-snap-shot-config";
export const REQUEST_SNAP_SHOT_PERMISSIONS_CHANNEL = "desktop:request-snap-shot-permissions";
export const GET_SNAP_SHOT_STATE_CHANNEL = "desktop:get-snap-shot-state";
export const CHECK_SNAP_SHOT_SHORTCUT_CHANNEL = "desktop:check-snap-shot-shortcut";
export const SET_SNAP_SHOT_SHORTCUT_SUPPRESSED_CHANNEL =
  "desktop:set-snap-shot-shortcut-suppressed";
export const LIST_PENDING_SNAP_SHOTS_CHANNEL = "desktop:list-pending-snap-shots";
export const READ_SNAP_SHOT_CHANNEL = "desktop:read-snap-shot";
export const SET_SNAP_SHOT_ANIMATION_DESTINATION_CHANNEL =
  "desktop:set-snap-shot-animation-destination";
export const DISMISS_SNAP_SHOT_ANIMATION_CHANNEL = "desktop:dismiss-snap-shot-animation";
export const ACKNOWLEDGE_SNAP_SHOT_CHANNEL = "desktop:acknowledge-snap-shot";
export const GET_CONNECTION_CATALOG_CHANNEL = "desktop:get-connection-catalog";
export const SET_CONNECTION_CATALOG_CHANNEL = "desktop:set-connection-catalog";
export const DISCOVER_SSH_HOSTS_CHANNEL = "desktop:discover-ssh-hosts";
export const RESOLVE_SSH_HOST_CHANNEL = "desktop:resolve-ssh-host";
export const ENSURE_SSH_ENVIRONMENT_CHANNEL = "desktop:ensure-ssh-environment";
export const DISCONNECT_SSH_ENVIRONMENT_CHANNEL = "desktop:disconnect-ssh-environment";
export const FETCH_SSH_ENVIRONMENT_DESCRIPTOR_CHANNEL = "desktop:fetch-ssh-environment-descriptor";
export const BOOTSTRAP_SSH_BEARER_SESSION_CHANNEL = "desktop:bootstrap-ssh-bearer-session";
export const FETCH_SSH_SESSION_STATE_CHANNEL = "desktop:fetch-ssh-session-state";
export const SSH_PASSWORD_PROMPT_CHANNEL = "desktop:ssh-password-prompt";
export const RESOLVE_SSH_PASSWORD_PROMPT_CHANNEL = "desktop:resolve-ssh-password-prompt";
export const SSH_PASSWORD_PROMPT_SETTLED_CHANNEL = "desktop:ssh-password-prompt-settled";
export const GET_SERVER_EXPOSURE_STATE_CHANNEL = "desktop:get-server-exposure-state";
export const SET_SERVER_EXPOSURE_MODE_CHANNEL = "desktop:set-server-exposure-mode";
export const SET_TAILSCALE_SERVE_ENABLED_CHANNEL = "desktop:set-tailscale-serve-enabled";
export const GET_ADVERTISED_ENDPOINTS_CHANNEL = "desktop:get-advertised-endpoints";
export const GET_WSL_STATE_CHANNEL = "desktop:get-wsl-state";
export const SET_WSL_BACKEND_ENABLED_CHANNEL = "desktop:set-wsl-backend-enabled";
export const SET_WSL_DISTRO_CHANNEL = "desktop:set-wsl-distro";
export const SET_WSL_ONLY_CHANNEL = "desktop:set-wsl-only";
export const SSH_PASSWORD_PROMPT_CANCELLED_RESULT = "ssh-password-prompt-cancelled";
export const PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL = "desktop:preview-set-forwarded-shortcuts";
export const PREVIEW_CREATE_TAB_CHANNEL = "desktop:preview-create-tab";
export const PREVIEW_CLOSE_TAB_CHANNEL = "desktop:preview-close-tab";
export const PREVIEW_REGISTER_WEBVIEW_CHANNEL = "desktop:preview-register-webview";
export const PREVIEW_NAVIGATE_CHANNEL = "desktop:preview-navigate";
export const PREVIEW_GO_BACK_CHANNEL = "desktop:preview-go-back";
export const PREVIEW_GO_FORWARD_CHANNEL = "desktop:preview-go-forward";
export const PREVIEW_STOP_LOADING_CHANNEL = "desktop:preview-stop-loading";
export const PREVIEW_REFRESH_CHANNEL = "desktop:preview-refresh";
export const PREVIEW_ZOOM_IN_CHANNEL = "desktop:preview-zoom-in";
export const PREVIEW_ZOOM_OUT_CHANNEL = "desktop:preview-zoom-out";
export const PREVIEW_RESET_ZOOM_CHANNEL = "desktop:preview-reset-zoom";
export const PREVIEW_SET_ZOOM_FACTOR_CHANNEL = "desktop:preview-set-zoom-factor";
export const PREVIEW_HARD_RELOAD_CHANNEL = "desktop:preview-hard-reload";
export const PREVIEW_SET_COLOR_SCHEME_CHANNEL = "desktop:preview-set-color-scheme";
export const PREVIEW_SET_AUDIO_MUTED_CHANNEL = "desktop:preview-set-audio-muted";
export const PREVIEW_FIND_IN_PAGE_CHANNEL = "desktop:preview-find-in-page";
export const PREVIEW_STOP_FIND_IN_PAGE_CHANNEL = "desktop:preview-stop-find-in-page";
export const PREVIEW_SET_SHOWN_CHANNEL = "desktop:preview-set-shown";
export const PREVIEW_SET_CAPTURE_DRAWN_CHANNEL = "desktop:preview-set-capture-drawn";
export const PREVIEW_OPEN_DEVTOOLS_CHANNEL = "desktop:preview-open-devtools";
export const PREVIEW_CLEAR_COOKIES_CHANNEL = "desktop:preview-clear-cookies";
export const PREVIEW_CLEAR_CACHE_CHANNEL = "desktop:preview-clear-cache";
export const PREVIEW_GET_CONFIG_CHANNEL = "desktop:preview-get-config";
export const PREVIEW_IMPORT_SOURCES_CHANNEL = "desktop:preview-import-sources";
export const PREVIEW_IMPORT_COOKIES_CHANNEL = "desktop:preview-import-cookies";
export const PREVIEW_SET_ANNOTATION_THEME_CHANNEL = "desktop:preview-set-annotation-theme";
export const PREVIEW_SET_ANNOTATION_SEND_ENABLED_CHANNEL =
  "desktop:preview-set-annotation-send-enabled";
export const PREVIEW_PICK_ELEMENT_CHANNEL = "desktop:preview-pick-element";
export const PREVIEW_CANCEL_PICK_ELEMENT_CHANNEL = "desktop:preview-cancel-pick-element";
export const PREVIEW_CAPTURE_SCREENSHOT_CHANNEL = "desktop:preview-capture-screenshot";
export const PREVIEW_CAPTURE_SCREENSHOT_DATA_URL_CHANNEL =
  "desktop:preview-capture-screenshot-data-url";
export const PREVIEW_CAPTURE_VIEWPORT_RECT_DATA_URL_CHANNEL =
  "desktop:preview-capture-viewport-rect-data-url";
export const PREVIEW_REVEAL_ARTIFACT_CHANNEL = "desktop:preview-reveal-artifact";
export const PREVIEW_COPY_ARTIFACT_CHANNEL = "desktop:preview-copy-artifact";
export const PREVIEW_PICTURE_IN_PICTURE_OPEN_CHANNEL = "desktop:preview-pip-open";
export const PREVIEW_PICTURE_IN_PICTURE_CLOSE_CHANNEL = "desktop:preview-pip-close";
export const PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL = "desktop:preview-pip-frame";
export const PREVIEW_RECORDING_START_CHANNEL = "desktop:preview-recording-start";
export const PREVIEW_RECORDING_STOP_CHANNEL = "desktop:preview-recording-stop";
export const PREVIEW_RECORDING_SAVE_CHANNEL = "desktop:preview-recording-save";
export const PREVIEW_STATE_CHANGE_CHANNEL = "desktop:preview-state-change";
export const PREVIEW_POINTER_EVENT_CHANNEL = "desktop:preview-pointer-event";
export const PREVIEW_OPEN_LINK_CHANNEL = "desktop:preview-open-link";
export const PREVIEW_FIND_RESULT_CHANNEL = "desktop:preview-find-result";
export const PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL = "desktop:preview-tunnel-access-request";
export const PREVIEW_TUNNEL_ACCESS_RESOLVE_CHANNEL = "desktop:preview-tunnel-access-resolve";
export const PORT_FORWARD_START_CHANNEL = "desktop:port-forward-start";
export const PORT_FORWARD_STOP_CHANNEL = "desktop:port-forward-stop";
export const PORT_FORWARD_LIST_CHANNEL = "desktop:port-forward-list";
export const PORT_FORWARD_CHANGE_CHANNEL = "desktop:port-forward-change";
export const PORT_FORWARD_SHARES_LOOPBACK_CHANNEL = "desktop:port-forward-shares-loopback";

export const MAC_PERMISSION_HELPER_CHANNEL = "desktop:mac-permission-helper";

export const CHECK_SYSTEM_PERMISSION_CHANNEL = "desktop:check-system-permission";

export const PREVIEW_RECORDING_INPUT_CHANNEL = "desktop:preview-recording-input";

export const PREVIEW_ANNOTATION_VOICE_EVENT_CHANNEL = "desktop:preview-annotation-voice-event";
export const PREVIEW_ANNOTATION_VOICE_STATE_CHANNEL = "desktop:preview-annotation-voice-state";

export const RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL = "desktop:receive-provider-auth-callback";
export const CANCEL_PROVIDER_AUTH_CALLBACK_CHANNEL = "desktop:cancel-provider-auth-callback";
export const TAKE_LEGACY_LOCAL_STORAGE_CHANNEL = "desktop:take-legacy-local-storage";
export const COMPLETE_LEGACY_LOCAL_STORAGE_CHANNEL = "desktop:complete-legacy-local-storage";
export const GET_CLUB_AUTH_SESSION_CHANNEL = "desktop:get-club-auth-session";
export const BEGIN_CLUB_LOGIN_CHANNEL = "desktop:begin-club-login";
export const LOGOUT_CLUB_CHANNEL = "desktop:logout-club";
export const CLUB_AUTH_CHANGED_CHANNEL = "desktop:club-auth-changed";
export const GET_CLUB_HUB_ENVIRONMENT_CHANNEL = "desktop:get-club-hub-environment";
export const SET_CLUB_HUB_ENVIRONMENT_CHANNEL = "desktop:set-club-hub-environment";

export const GET_CLUB_HUB_STATE_CHANNEL = "desktop:get-club-hub-state";
export const CONNECT_CLUB_HUB_CHANNEL = "desktop:connect-club-hub";
export const DISCONNECT_CLUB_HUB_CHANNEL = "desktop:disconnect-club-hub";
export const LIST_CLUB_HUB_ROOMS_CHANNEL = "desktop:list-club-hub-rooms";
export const LIST_CLUB_HUB_COMPUTERS_CHANNEL = "desktop:list-club-hub-computers";
export const CREATE_CLUB_HUB_COMPUTER_ENROLLMENT_CHANNEL =
  "desktop:create-club-hub-computer-enrollment";
export const LIST_CLUB_HUB_APPROVALS_CHANNEL = "desktop:list-club-hub-approvals";
export const GET_CLUB_HUB_ROOM_SNAPSHOT_CHANNEL = "desktop:get-club-hub-room-snapshot";
export const SEND_CLUB_HUB_MESSAGE_CHANNEL = "desktop:send-club-hub-message";
export const RETRY_CLUB_HUB_MESSAGE_CHANNEL = "desktop:retry-club-hub-message";
export const DISCARD_CLUB_HUB_MESSAGE_CHANNEL = "desktop:discard-club-hub-message";
export const SEND_CLUB_HUB_ATTACHMENT_MESSAGE_CHANNEL = "desktop:send-club-hub-attachment-message";
export const CANCEL_CLUB_HUB_ATTACHMENT_READ_CHANNEL = "desktop:cancel-club-hub-attachment-read";
export const READ_CLUB_HUB_ATTACHMENT_CHANNEL = "desktop:read-club-hub-attachment";
export const MARK_CLUB_HUB_ROOM_READ_CHANNEL = "desktop:mark-club-hub-room-read";
export const CREATE_CLUB_HUB_TASK_CHANNEL = "desktop:create-club-hub-task";
export const TOGGLE_CLUB_HUB_REACTION_CHANNEL = "desktop:toggle-club-hub-reaction";
export const DECIDE_CLUB_HUB_APPROVAL_CHANNEL = "desktop:decide-club-hub-approval";
export const REVOKE_CLUB_HUB_TASK_GRANT_CHANNEL = "desktop:revoke-club-hub-task-grant";
export const SET_CLUB_HUB_TASK_STATUS_CHANNEL = "desktop:set-club-hub-task-status";
export const TAKEOVER_CLUB_HUB_TASK_CHANNEL = "desktop:takeover-club-hub-task";
export const CREATE_CLUB_HUB_ROOM_CHANNEL = "desktop:create-club-hub-room";
export const JOIN_CLUB_HUB_ROOM_CHANNEL = "desktop:join-club-hub-room";
export const ADD_CLUB_HUB_MEMBER_CHANNEL = "desktop:add-club-hub-member";
export const SEARCH_CLUB_HUB_USERS_CHANNEL = "desktop:search-club-hub-users";
export const SEARCH_CLUB_HUB_AGENTS_CHANNEL = "desktop:search-club-hub-agents";
export const SET_CLUB_HUB_AGENT_COLLABORATION_CHANNEL = "desktop:set-club-hub-agent-collaboration";
export const SET_CLUB_HUB_ROOM_PREFS_CHANNEL = "desktop:set-club-hub-room-prefs";
export const FOCUS_CLUB_HUB_ROOMS_CHANNEL = "desktop:focus-club-hub-rooms";
export const REQUEST_CLUB_HUB_OUTREACH_CHANNEL = "desktop:request-club-hub-outreach";
export const LIST_CLUB_HUB_PUBLIC_ROOMS_CHANNEL = "desktop:list-club-hub-public-rooms";
export const GET_CLUB_HUB_PUSH_PREFERENCES_CHANNEL = "desktop:get-club-hub-push-preferences";
export const UPDATE_CLUB_HUB_PUSH_PREFERENCES_CHANNEL = "desktop:update-club-hub-push-preferences";
export const GET_CLUB_HUB_OWNER_MEMORY_CHANNEL = "desktop:get-club-hub-owner-memory";
export const PUT_CLUB_HUB_OWNER_MEMORY_CHANNEL = "desktop:put-club-hub-owner-memory";
export const GET_CLUB_HUB_ROOM_MEMORY_CHANNEL = "desktop:get-club-hub-room-memory";
export const PUT_CLUB_HUB_ROOM_MEMORY_CHANNEL = "desktop:put-club-hub-room-memory";
export const LIST_CLUB_HUB_ROOM_MEMORY_REQUESTS_CHANNEL =
  "desktop:list-club-hub-room-memory-requests";
export const ANSWER_CLUB_HUB_ROOM_MEMORY_REQUEST_CHANNEL =
  "desktop:answer-club-hub-room-memory-request";
export const UPDATE_CLUB_HUB_ROOM_CHANNEL = "desktop:update-club-hub-room";
export const REMOVE_CLUB_HUB_ROOM_MEMBER_CHANNEL = "desktop:remove-club-hub-room-member";
export const DISSOLVE_CLUB_HUB_ROOM_CHANNEL = "desktop:dissolve-club-hub-room";
export const CLUB_HUB_EVENT_CHANNEL = "desktop:club-hub-event";

export const RESTART_AUDIO_SERVICE_CHANNEL = "desktop:restart-audio-service";

export const COPY_FILE_CHANNEL = "desktop:copy-file";
export const START_FILE_DRAG_CHANNEL = "desktop:start-file-drag";

export const QUICK_COMPOSER_GET_STATE_CHANNEL = "desktop:quick-composer-get-state";
export const QUICK_COMPOSER_CHECK_SHORTCUT_CHANNEL = "desktop:quick-composer-check-shortcut";
export const QUICK_COMPOSER_SET_SHORTCUT_SUPPRESSED_CHANNEL =
  "desktop:quick-composer-set-shortcut-suppressed";
export const QUICK_COMPOSER_OPEN_CHANNEL = "desktop:quick-composer-open";
export const QUICK_COMPOSER_PUBLISH_OWN_AGENTS_CHANNEL =
  "desktop:quick-composer-publish-own-agents";
export const QUICK_COMPOSER_SET_HOST_READY_CHANNEL = "desktop:quick-composer-set-host-ready";
export const QUICK_COMPOSER_COMPLETE_HOST_SEND_CHANNEL =
  "desktop:quick-composer-complete-host-send";
export const QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL = "desktop:quick-composer-host-send-request";
export const QUICK_COMPOSER_NAVIGATE_CHANNEL = "desktop:quick-composer-navigate";
export const QUICK_COMPOSER_STATE_CHANGED_CHANNEL = "desktop:quick-composer-state-changed";

export const QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL = "quick-composer:get-snapshot";
export const QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL = "quick-composer:snapshot";
export const QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL = "quick-composer:submit";
export const QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL = "quick-composer:update-draft";
export const QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL = "quick-composer:clear-error";
export const QUICK_COMPOSER_WINDOW_HIDE_CHANNEL = "quick-composer:hide";
export const QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL = "quick-composer:resize";
export const QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL = "quick-composer:pick-files";
export const QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL = "quick-composer:start-snap";
export const QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL = "quick-composer:reauthorize-screen";
export const QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL =
  "quick-composer:open-screen-settings";
export const QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL = "quick-composer:relaunch-app";
export const QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL = "quick-composer-snap:get-init";
export const QUICK_COMPOSER_SNAP_PROBE_CHANNEL = "quick-composer-snap:probe";
export const QUICK_COMPOSER_SNAP_HOVER_CHANNEL = "quick-composer-snap:hover";
export const QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL = "quick-composer-snap:bounds";
export const QUICK_COMPOSER_SNAP_CONFIRM_CHANNEL = "quick-composer-snap:confirm";
export const QUICK_COMPOSER_SNAP_CANCEL_CHANNEL = "quick-composer-snap:cancel";
