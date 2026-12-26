const { withSettingsGradle } = require("expo/config-plugins");
const { hasCrashReportingConfig } = require("../src/features/observability/reportingConfig.ts");

const EXCLUDE = "expoAutolinking.exclude = (expoAutolinking.exclude ?: []) + ['expo-observe']";
const AUTOLINK = /^expoAutolinking\.useExpoModules\(\)$/m;

module.exports = function withAndroidCrashReporting(config) {
  return withSettingsGradle(config, (nextConfig) => {
    const contents = nextConfig.modResults.contents.replace(`${EXCLUDE}\n`, "");
    if (hasCrashReportingConfig(nextConfig.extra)) {
      nextConfig.modResults.contents = contents;
      return nextConfig;
    }
    if (nextConfig.modResults.language !== "groovy" || !AUTOLINK.test(contents)) {
      throw new Error("withAndroidCrashReporting: Expo's Android autolinking settings changed.");
    }
    // Expo can instantiate registered modules before the JS startup guard runs.
    nextConfig.modResults.contents = contents.replace(AUTOLINK, `${EXCLUDE}\n$&`);
    return nextConfig;
  });
};
