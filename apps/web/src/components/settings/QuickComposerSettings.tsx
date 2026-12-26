import {
  DEFAULT_QUICK_COMPOSER_SHORTCUT,
  type DesktopQuickComposerShortcutAvailability,
  type DesktopQuickComposerState,
  type QuickComposerShortcut,
} from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { isElectron } from "../../env";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { formatSnapShotShortcutLabel } from "../../lib/snapShotShortcut";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { SnapShotShortcutKeys } from "../desktop/SnapShotShortcutKeys";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { commandLabel, keybindingFromKeyboardEvent } from "./KeybindingsSettings.logic";
import {
  isDefaultQuickComposerShortcut,
  quickComposerKeybindingConflict,
  quickComposerShortcutStatus,
  quickComposerStatus,
  sameQuickComposerShortcut,
} from "./QuickComposerSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type ShortcutCheckState =
  | { readonly status: "idle"; readonly availability: null }
  | {
      readonly status: "checking";
      readonly shortcut: QuickComposerShortcut;
      readonly savedShortcut: QuickComposerShortcut;
      readonly availability: null;
    }
  | {
      readonly status: "checked";
      readonly shortcut: QuickComposerShortcut;
      readonly savedShortcut: QuickComposerShortcut;
      readonly availability: DesktopQuickComposerShortcutAvailability;
    };

export function QuickComposerSettings() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const bridge = isElectron ? window.desktopBridge?.quickComposer : undefined;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const settings = useClientSettings((current) => ({
    quickComposerEnabled: current.quickComposerEnabled,
    quickComposerShortcut: current.quickComposerShortcut,
  }));

  const [state, setState] = useState<DesktopQuickComposerState | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [candidate, setCandidate] = useState<QuickComposerShortcut>(settings.quickComposerShortcut);
  const [renderedSaved, setRenderedSaved] = useState<QuickComposerShortcut>(
    settings.quickComposerShortcut,
  );
  const [latestCheck, setLatestCheck] = useState<ShortcutCheckState>({
    status: "idle",
    availability: null,
  });
  const checkSeqRef = useRef(0);
  const recordingSeqRef = useRef(0);

  if (!sameQuickComposerShortcut(renderedSaved, settings.quickComposerShortcut)) {
    setRenderedSaved(settings.quickComposerShortcut);
    setCandidate(settings.quickComposerShortcut);
    setLatestCheck({ status: "idle", availability: null });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads and subscribes to desktop Quick Composer shortcut registration state
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge.getState().then(
      (next) => {
        if (active) setState(next);
      },
      () => undefined,
    );
    const unsubscribe = bridge.onStateChanged((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
      void bridge.setShortcutSuppressed(false).catch(() => undefined);
    };
  }, [bridge]);

  if (!bridge) return null;

  const savedShortcut = settings.quickComposerShortcut;
  const shortcutChanged = !sameQuickComposerShortcut(candidate, savedShortcut);
  const shortcutCheck: ShortcutCheckState =
    latestCheck.status === "idle" ||
    (sameQuickComposerShortcut(latestCheck.shortcut, candidate) &&
      sameQuickComposerShortcut(latestCheck.savedShortcut, savedShortcut))
      ? latestCheck
      : { status: "idle", availability: null };
  const conflict = shortcutChanged ? quickComposerKeybindingConflict(candidate, keybindings) : null;
  const conflictCommandLabel = conflict ? commandLabel(conflict, messages) : null;
  const canSaveShortcut =
    shortcutChanged && conflict === null && shortcutCheck.availability?.available === true;

  const stopRecording = () => {
    recordingSeqRef.current += 1;
    setRecording(false);
    void bridge.setShortcutSuppressed(false).catch(() => undefined);
  };

  const startRecording = async () => {
    if (busy) return;
    if (recording) {
      stopRecording();
      return;
    }
    const seq = ++recordingSeqRef.current;
    try {
      await bridge.setShortcutSuppressed(true);
      if (seq !== recordingSeqRef.current) {
        void bridge.setShortcutSuppressed(false).catch(() => undefined);
        return;
      }
      setRecording(true);
    } catch {
      if (seq !== recordingSeqRef.current) return;
      toastManager.add({
        type: "error",
        title: gt("Could not start shortcut recording."),
      });
    }
  };

  const probeCandidate = (next: QuickComposerShortcut) => {
    setCandidate(next);
    if (sameQuickComposerShortcut(next, savedShortcut)) {
      setLatestCheck({ status: "idle", availability: null });
      return;
    }
    const localConflict = quickComposerKeybindingConflict(next, keybindings);
    if (localConflict) {
      setLatestCheck({ status: "idle", availability: null });
      return;
    }
    const seq = ++checkSeqRef.current;
    setLatestCheck({
      status: "checking",
      shortcut: next,
      savedShortcut,
      availability: null,
    });
    void bridge.checkShortcut(next).then(
      (availability) => {
        if (seq !== checkSeqRef.current) return;
        setLatestCheck({
          status: "checked",
          shortcut: next,
          savedShortcut,
          availability,
        });
      },
      () => {
        if (seq !== checkSeqRef.current) return;
        setLatestCheck({
          status: "checked",
          shortcut: next,
          savedShortcut,
          availability: {
            available: false,
            message: gt("Could not verify this shortcut."),
          },
        });
      },
    );
  };

  const handleShortcutKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording || event.key === "Tab" || event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      stopRecording();
      return;
    }
    if (["Shift", "Meta", "OS", "Control", "Alt", "AltGraph"].includes(event.key)) {
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      return;
    }
    const input = keybindingFromKeyboardEvent(event, navigator.platform);
    if (!input) return;
    const parsed = parseKeybindingShortcut(input);
    if (!parsed) return;
    stopRecording();
    probeCandidate(parsed);
  };

  const savePatch = async (patch: {
    readonly quickComposerEnabled?: boolean;
    readonly quickComposerShortcut?: QuickComposerShortcut;
  }) => {
    setBusy(true);
    try {
      await updateClientSettings(patch);
      const refreshed = await bridge.getState();
      setState(refreshed);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Couldn't save Quick Composer settings"),
        description: error instanceof Error ? error.message : gt("Try again."),
      });
    } finally {
      setBusy(false);
    }
  };

  const displayShortcut = shortcutChanged ? candidate : (state?.shortcut ?? savedShortcut);
  const shortcutStatusText = quickComposerShortcutStatus(
    {
      state,
      changed: shortcutChanged,
      checking: shortcutCheck.status === "checking",
      availability: shortcutCheck.availability,
      conflictCommandLabel,
    },
    messages,
  );

  return (
    <SettingsSection id="quick-composer" title={gt("Quick Composer")} hideTitle={isElectron}>
      <SettingsRow
        {...setting("quick-composer-enabled")}
        help={gt("Message your own Agents or create tasks from any app.")}
        status={quickComposerStatus(state, settings.quickComposerEnabled, messages)}
        control={
          <>
            {settings.quickComposerEnabled ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void bridge.open().catch(() => undefined)}
              >
                <T>Open</T>
              </Button>
            ) : null}
            <Switch
              checked={settings.quickComposerEnabled}
              disabled={busy || state?.supported === false}
              aria-label={gt("Enable Quick Composer")}
              onCheckedChange={(checked) => {
                void savePatch({ quickComposerEnabled: checked });
              }}
            />
          </>
        }
      />
      {settings.quickComposerEnabled && state?.supported !== false ? (
        <SettingsRow
          {...setting("quick-composer-shortcut")}
          status={shortcutStatusText}
          control={
            <>
              <Button
                type="button"
                size="xs"
                variant={recording ? "secondary" : "outline"}
                disabled={busy}
                aria-label={gt("Record Quick Composer shortcut, currently {shortcut}", {
                  shortcut: formatSnapShotShortcutLabel(displayShortcut),
                })}
                aria-pressed={recording}
                data-keybinding-capture=""
                onClick={() => void startRecording()}
                onKeyDown={handleShortcutKeyDown}
                onBlur={stopRecording}
              >
                {recording ? (
                  gt("Press shortcut…")
                ) : (
                  <SnapShotShortcutKeys shortcut={displayShortcut} />
                )}
              </Button>
              {shortcutChanged ? (
                <>
                  <Button
                    size="xs"
                    disabled={!canSaveShortcut || busy}
                    onClick={() => void savePatch({ quickComposerShortcut: candidate })}
                  >
                    {busy ? gt("Saving…") : gt("Save")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      stopRecording();
                      checkSeqRef.current += 1;
                      setCandidate(savedShortcut);
                      setLatestCheck({ status: "idle", availability: null });
                    }}
                  >
                    <T>Cancel</T>
                  </Button>
                </>
              ) : !isDefaultQuickComposerShortcut(savedShortcut) ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => probeCandidate(DEFAULT_QUICK_COMPOSER_SHORTCUT)}
                >
                  <T>Reset</T>
                </Button>
              ) : null}
            </>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
