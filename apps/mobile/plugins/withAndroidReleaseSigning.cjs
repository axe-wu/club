const { withAppBuildGradle } = require("expo/config-plugins");

// Release builds sign with the keystore named by Gradle properties (ORG_GRADLE_PROJECT_* in CI)
// and keep Expo's debug signing when none is given, so local release runs still work.
const MARKER = "// withAndroidReleaseSigning";

const RELEASE_SIGNING_CONFIG = `
        ${MARKER}
        if (findProperty('clubReleaseStoreFile')) {
            release {
                storeFile file(findProperty('clubReleaseStoreFile'))
                storePassword findProperty('clubReleaseStorePassword')
                keyAlias findProperty('clubReleaseKeyAlias')
                keyPassword findProperty('clubReleaseKeyPassword')
            }
        }`;

const DEBUG_SIGNED_RELEASE =
  /(release \{\n(?:\s*\/\/[^\n]*\n)*\s*)signingConfig signingConfigs\.debug/;

function applyReleaseSigning(contents) {
  if (contents.includes(MARKER)) return contents;
  const anchor = "    signingConfigs {";
  const index = contents.indexOf(anchor);
  if (index === -1 || !DEBUG_SIGNED_RELEASE.test(contents)) {
    throw new Error(
      "withAndroidReleaseSigning: could not find signingConfigs or the debug-signed release build type in app/build.gradle — the Expo template changed; update the plugin anchors.",
    );
  }
  const withConfig =
    contents.slice(0, index + anchor.length) +
    RELEASE_SIGNING_CONFIG +
    contents.slice(index + anchor.length);
  return withConfig.replace(
    DEBUG_SIGNED_RELEASE,
    "$1signingConfig findProperty('clubReleaseStoreFile') ? signingConfigs.release : signingConfigs.debug",
  );
}

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "groovy") {
      throw new Error("withAndroidReleaseSigning: app/build.gradle must be Groovy.");
    }
    nextConfig.modResults.contents = applyReleaseSigning(nextConfig.modResults.contents);
    return nextConfig;
  });
};

module.exports.applyReleaseSigning = applyReleaseSigning;
