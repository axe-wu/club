import { describe, expect, it } from "vite-plus/test";

import withAndroidReleaseSigning from "./withAndroidReleaseSigning.cjs";

const { applyReleaseSigning } = withAndroidReleaseSigning as unknown as {
  applyReleaseSigning: (contents: string) => string;
};

// Trimmed from expo-template-bare-minimum@58 android/app/build.gradle.
const APP_BUILD_GRADLE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution! In production, you need to generate your own keystore file.
            // see https://reactnative.dev/docs/signed-apk-android.
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
}
`;

describe("withAndroidReleaseSigning", () => {
  it("signs release with the provided keystore and keeps debug signing as the fallback", () => {
    const output = applyReleaseSigning(APP_BUILD_GRADLE);
    expect(output).toContain("storeFile file(findProperty('clubReleaseStoreFile'))");
    expect(output).toContain(
      "signingConfig findProperty('clubReleaseStoreFile') ? signingConfigs.release : signingConfigs.debug",
    );
    // The debug build type still signs with the debug keystore.
    expect(output).toContain("debug {\n            signingConfig signingConfigs.debug\n");
    expect(applyReleaseSigning(output)).toBe(output);
  });

  it("fails prebuild when the template no longer has the expected anchors", () => {
    expect(() =>
      applyReleaseSigning(
        APP_BUILD_GRADLE.replace(
          "signingConfig signingConfigs.debug\n            minify",
          "minify",
        ),
      ),
    ).toThrow("the Expo template changed");
  });
});
