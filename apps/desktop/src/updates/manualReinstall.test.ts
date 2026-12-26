import { describe, expect, it } from "vite-plus/test";

import {
  isBelowMinimumAutoUpdateVersion,
  isUnrecoverableAutoUpdateFailure,
} from "./manualReinstall.ts";

describe("manualReinstall", () => {
  it("flags builds strictly below minimumAutoUpdateVersion", () => {
    expect(isBelowMinimumAutoUpdateVersion("0.2.18", "0.2.20")).toBe(true);
    expect(isBelowMinimumAutoUpdateVersion("0.2.19", "0.2.20")).toBe(true);
    expect(isBelowMinimumAutoUpdateVersion("0.2.20", "0.2.20")).toBe(false);
    expect(isBelowMinimumAutoUpdateVersion("0.2.35", "0.2.20")).toBe(false);
    expect(isBelowMinimumAutoUpdateVersion("0.2.18", undefined)).toBe(false);
    expect(isBelowMinimumAutoUpdateVersion("0.2.18", "not-a-semver")).toBe(false);
  });

  it("classifies signing, missing-artifact, and repeated install failures as unrecoverable", () => {
    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "install",
        message: "Update install failed",
        cause: "Code signature at URL file:///Club.app did not pass validation",
      }),
    ).toBe(true);

    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "download",
        message: "Download failed",
        cause: "HttpError: 404 Not Found for Club-0.2.19-bridge.1-arm64.zip",
      }),
    ).toBe(true);

    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "download",
        message: "Download failed",
        cause: "sha512 checksum mismatch",
      }),
    ).toBe(true);

    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "install",
        message: "Quit and install failed",
        targetVersion: "0.2.36",
        notAppliedVersion: "0.2.36",
      }),
    ).toBe(true);
  });

  it("keeps transient network failures retryable", () => {
    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "check",
        message: "Check failed",
        cause: "Error [ETIMEDOUT]: connect ETIMEDOUT",
      }),
    ).toBe(false);

    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "download",
        message: "Download failed",
        cause: "Error [ECONNRESET]: socket hang up",
      }),
    ).toBe(false);

    expect(
      isUnrecoverableAutoUpdateFailure({
        context: "check",
        message: "Check failed",
        cause: "HttpError: 503 Service Unavailable",
      }),
    ).toBe(false);
  });
});
