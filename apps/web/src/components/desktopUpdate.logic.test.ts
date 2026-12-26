import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveClubAboutUpdatePresentation,
  resolveClubManualCheckToast,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState = (overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "0.1.16",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  ...overrides,
});

describe("Club 关于页更新状态与反馈", () => {
  it("已是最新版本时保持「检查更新」动作文案，并在说明行展示当前已是最新版本与检查时间", () => {
    const nowMs = Date.parse("2026-11-25T13:15:30.000Z");
    const recent = resolveClubAboutUpdatePresentation({
      state: baseState({ status: "up-to-date", checkedAt: "2026-11-25T13:15:10.000Z" }),
      action: "none",
      appOffTrack: false,
      disabledReason: null,
      nowMs,
    });
    expect(recent).toEqual({
      buttonLabel: "Check for updates",
      description: "You're on the latest version · Checked just now",
      descriptionTone: "muted",
    });
  });

  it("检查更新失败时返回错误语气说明，不再静默为空", () => {
    const failed = resolveClubAboutUpdatePresentation({
      state: baseState({
        status: "error",
        errorContext: "check",
        message: "Cannot parse update info from latest-mac.yml",
      }),
      action: "none",
      appOffTrack: false,
      disabledReason: null,
    });
    expect(failed).toEqual({
      buttonLabel: "Check for updates",
      description: "Could not check for updates. Try again later.",
      descriptionTone: "error",
    });
  });

  it("手动点击检查更新后，对已是最新、checked=true 的检查失败、不可检查和发现新版均输出明确提示", () => {
    expect(
      resolveClubManualCheckToast({
        result: { checked: true, state: baseState({ status: "up-to-date" }) },
        appOffTrack: false,
      }),
    ).toEqual({
      type: "info",
      title: "Up to date",
      description: "Club 0.1.16 is the latest version.",
    });

    expect(
      resolveClubManualCheckToast({
        result: {
          checked: true,
          state: baseState({
            status: "error",
            errorContext: "check",
            message: "ERR_UPDATER_INVALID_UPDATE_INFO",
          }),
        },
        appOffTrack: false,
      }),
    ).toEqual({
      type: "error",
      title: "Update check failed",
      description: "ERR_UPDATER_INVALID_UPDATE_INFO",
    });

    expect(
      resolveClubManualCheckToast({
        result: {
          checked: false,
          state: baseState({ status: "disabled", enabled: false, message: "开发构建未启用更新" }),
        },
        appOffTrack: false,
      }),
    ).toEqual({
      type: "error",
      title: "Could not check for updates",
      description: "开发构建未启用更新",
    });

    expect(
      resolveClubManualCheckToast({
        result: {
          checked: true,
          state: baseState({ status: "available", availableVersion: "0.1.17" }),
        },
        appOffTrack: false,
      }),
    ).toEqual({
      type: "info",
      title: "New version available",
      description: "Club 0.1.17 is available.",
    });
  });

  it("版本过旧或无法原地更新时切换为手动重新安装入口与引导文案", () => {
    const outdated = baseState({
      status: "error",
      availableVersion: "0.2.36",
      errorContext: "check",
      canRetry: false,
      manualReinstallUrl: "https://club.example.test",
    });

    expect(resolveDesktopUpdateButtonAction(outdated)).toBe("manual-reinstall");
    expect(
      resolveClubAboutUpdatePresentation({
        state: outdated,
        action: "manual-reinstall",
        appOffTrack: false,
        disabledReason: null,
      }),
    ).toEqual({
      buttonLabel: "Go to download",
      description:
        "Your current version is too old. Please download and reinstall from club.example.test.",
      descriptionTone: "error",
    });
    expect(
      resolveClubManualCheckToast({
        result: { checked: true, state: outdated },
        appOffTrack: false,
      }),
    ).toEqual({
      type: "error",
      title: "Reinstall required",
      description:
        "Your current version is too old. Please download and reinstall from club.example.test.",
    });
  });
});
