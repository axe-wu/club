// @effect-diagnostics nodeBuiltinImport:off -- Build-time storage partition names use Node.
import * as NodeCrypto from "node:crypto";
import type { ExpoConfig } from "expo/config";

import { resolveClubWebUrl } from "../../packages/shared/src/url.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

type AppVariant = "development" | "preview" | "production";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);
// Expo's TypeScript setup otherwise installs `typescript` on every start; we typecheck with tsrs.
process.env.EXPO_NO_TYPESCRIPT_SETUP = "1";

const serviceUrl = (repoEnv.EXPO_PUBLIC_CLUB_HUB_URL || repoEnv.CLUB_HUB_URL || "")
  .trim()
  .replace(/\/+$/, "");
if (serviceUrl) {
  const parsed = URL.parse(serviceUrl);
  if (
    !parsed ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.search ||
    !(
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))
    )
  ) {
    throw new Error("CLUB_HUB_URL must use HTTPS or a loopback HTTP address.");
  }
}
const APP_VARIANT = resolveAppVariant(repoEnv.APP_VARIANT);
const runtimeVersionPolicy =
  process.env.MOBILE_VERSION_POLICY ??
  (APP_VARIANT === "development" ? "appVersion" : "fingerprint");

const CLUB_IOS_ICON = "./assets/club-ios-icon.png";
const CLUB_IOS_SPLASH_LIGHT = "./assets/club-splash-light.png";
const CLUB_IOS_SPLASH_DARK = "./assets/club-splash-dark.png";
const CLUB_ANDROID_ADAPTIVE_BACKGROUND = "./assets/android-adaptive-background.png";
const CLUB_ANDROID_ADAPTIVE_FOREGROUND = "./assets/android-adaptive-foreground.png";
const CLUB_ANDROID_MONOCHROME_ICON = "./assets/android-icon-mark.png";
const CLUB_ANDROID_NOTIFICATION_ICON = "./assets/android-notification-icon.png";

const VARIANT_CONFIG = {
  development: {
    appName: "Club Dev",
    scheme: "club-dev",
    iosBundleIdentifier: "dev.club.ios.dev",
    androidPackage: "dev.club.android.dev",
  },
  preview: {
    appName: "Club Preview",
    scheme: "club-preview",
    iosBundleIdentifier: "dev.club.ios.preview",
    androidPackage: "dev.club.android.preview",
  },
  production: {
    appName: "Club",
    scheme: "club",
    iosBundleIdentifier: "dev.club.ios",
    androidPackage: "dev.club.android",
  },
} as const;

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    case undefined:
      return "production";
    default:
      throw new Error("APP_VARIANT must be development, preview, or production.");
  }
}

// Google Play caps versionCode at 2100000000; CI release builds pass a monotonically increasing one.
function resolveAndroidVersionCode(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const code = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || code > 2_100_000_000) {
    throw new Error("T3CODE_ANDROID_VERSION_CODE must be an integer from 1 to 2100000000.");
  }
  return code;
}

const variant = VARIANT_CONFIG[APP_VARIANT];
const androidVersionCode = resolveAndroidVersionCode(process.env.T3CODE_ANDROID_VERSION_CODE);
const iosBundleIdentifier = variant.iosBundleIdentifier;

const dmSansFonts = {
  regular: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
  medium: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf",
  bold: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf",
} as const;

const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-sharing",
  {
    ios: {
      // Club omits iOS extension targets without dedicated provisioning profiles.
      enabled: false,
      extensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
      appGroupId: `group.${iosBundleIdentifier}`,
      activationRule: {
        supportsText: true,
        supportsWebUrlWithMaxCount: 1,
        supportsImageWithMaxCount: 8,
        supportsMovieWithMaxCount: 8,
        supportsFileWithMaxCount: 8,
      },
    },
    android: {
      enabled: true,
      singleShareMimeTypes: ["*/*"],
      multipleShareMimeTypes: ["*/*"],
    },
  },
];

// Match iOS PostScript names on Android so RN and the native composer share fonts before runtime loading.

const config: ExpoConfig = {
  name: variant.appName,
  slug: "club",
  platforms: ["ios", "android"],
  scheme: variant.scheme,
  version: repoEnv.T3CODE_MOBILE_VERSION ?? "0.2.0",
  runtimeVersion: {
    // Skip costly fingerprinting on dev launches; preview and production OTAs require matching native projects.
    policy: runtimeVersionPolicy,
  },
  orientation: "portrait",
  icon: CLUB_IOS_ICON,
  userInterfaceStyle: "automatic",
  updates: { enabled: false },
  ios: {
    icon: CLUB_IOS_ICON,
    supportsTablet: true,
    requireFullScreen: process.env.T3_SHOWCASE_CAPTURE_BUILD === "1",
    bundleIdentifier: iosBundleIdentifier,
    associatedDomains: [],
    entitlements: {
      "keychain-access-groups": [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    },
    infoPlist: {
      // Keep Expo's own links on the variant scheme while accepting shared Club links.
      ...(variant.scheme === "club"
        ? {}
        : {
            CFBundleURLTypes: [
              { CFBundleURLSchemes: [variant.scheme, "club", iosBundleIdentifier] },
            ],
          }),
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: true,
      },
      NSLocalNetworkUsageDescription: "允许 Club 访问本地网络以连接你的电脑。",
      // Built with the iOS 27 SDK, only view controllers can hide or style the status bar.
      UIViewControllerBasedStatusBarAppearance: true,
      NSPhotoLibraryAddUsageDescription: "允许 Club 将图片保存到你的相册。",
      // System picture in picture needs background audio to start and survive outside the app.
      UIBackgroundModes: ["audio"],
      ITSAppUsesNonExemptEncryption: false,
      // Capture builds disable multitasking because iPadOS otherwise ignores orientation requests.
      ...(process.env.T3_SHOWCASE_CAPTURE_BUILD === "1"
        ? {
            "UISupportedInterfaceOrientations~ipad": [
              "UIInterfaceOrientationPortrait",
              "UIInterfaceOrientationPortraitUpsideDown",
              "UIInterfaceOrientationLandscapeLeft",
              "UIInterfaceOrientationLandscapeRight",
            ],
          }
        : {}),
    },
  },
  android: {
    icon: CLUB_IOS_ICON,
    package: variant.androidPackage,
    ...(variant.scheme === "club"
      ? {}
      : {
          intentFilters: [
            {
              action: "VIEW",
              category: ["BROWSABLE", "DEFAULT"],
              data: [{ scheme: "club", host: "threads" }],
            },
          ],
        }),
    ...(androidVersionCode === undefined ? {} : { versionCode: androidVersionCode }),
    ...(repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE
      ? { googleServicesFile: repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
    adaptiveIcon: {
      backgroundColor: "#111827",
      backgroundImage: CLUB_ANDROID_ADAPTIVE_BACKGROUND,
      foregroundImage: CLUB_ANDROID_ADAPTIVE_FOREGROUND,
      monochromeImage: CLUB_ANDROID_MONOCHROME_ICON,
    },
    // JS back dispatch needs RN's Android 16 shim and withAndroidPredictiveBackCompat on Android 13-15.
    predictiveBackGestureEnabled: true,
    // expo-sensors declares this for its pedometer, which the app does not use.
    blockedPermissions: ["android.permission.ACTIVITY_RECOGNITION"],
  },
  web: {
    favicon: CLUB_IOS_ICON,
  },
  plugins: [
    "expo-asset",
    [
      "expo-font",
      {
        ios: {
          fonts: [dmSansFonts.regular, dmSansFonts.medium, dmSansFonts.bold],
        },
        android: {
          fonts: [
            {
              fontFamily: "DMSans-Regular",
              fontDefinitions: [{ path: dmSansFonts.regular, weight: 400 }],
            },
            {
              fontFamily: "DMSans-Medium",
              fontDefinitions: [{ path: dmSansFonts.medium, weight: 500 }],
            },
            {
              fontFamily: "DMSans-Bold",
              fontDefinitions: [{ path: dmSansFonts.bold, weight: 700 }],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    sharingPlugin,
    [
      "expo-notifications",
      {
        icon: CLUB_ANDROID_NOTIFICATION_ICON,
        color: "#0C0F15",
        mode: APP_VARIANT === "development" ? "development" : "production",
      },
    ],
    "expo-web-browser",
    [
      "expo-quick-actions",
      {
        androidIcons: {
          shortcut_icon: {
            foregroundImage: CLUB_ANDROID_ADAPTIVE_FOREGROUND,
            backgroundColor: "#111827",
          },
        },
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission: "允许 Club 使用麦克风进行语音输入。",
        recordAudioAndroid: true,
        enableBackgroundPlayback: false,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "允许 Club 使用相机扫描电脑配对二维码。",
        microphonePermission: false,
        barcodeScannerEnabled: true,
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission: false,
        // `false` makes this plugin add RECORD_AUDIO to blockedPermissions, breaking Android dictation.
        microphonePermission: "允许 Club 使用麦克风进行语音输入。",
      },
    ],
    [
      "expo-splash-screen",
      {
        image: CLUB_IOS_SPLASH_LIGHT,
        resizeMode: "contain",
        backgroundColor: "#FBFAF7",
        imageWidth: 180,
        dark: {
          image: CLUB_IOS_SPLASH_DARK,
          backgroundColor: "#0C0F15",
        },
        android: {
          image: CLUB_IOS_SPLASH_LIGHT,
          imageWidth: 180,
          dark: { image: CLUB_IOS_SPLASH_DARK },
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          minSdkVersion: 24,
          // Skip R8 Java/Kotlin shrinking in release builds (~8.5m saved on CI; JS runs in Hermes bytecode).
          enableMinifyInReleaseBuilds: false,
          enableShrinkResourcesInReleaseBuilds: false,
          // SDK 58 lacks Kotlin 2.3's runtime-inert annotation. R8 needs explicit InputMerger constructors for widgets.
          extraProguardRules: [
            "-dontwarn kotlin.MustUseReturnValues",
            "-keep class * extends androidx.work.InputMerger { <init>(); }",
          ].join("\n"),
        },
        ios: {
          deploymentTarget: "18.0",
          // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
          extraPods: [
            { name: "GoogleUtilities", modular_headers: true },
            { name: "RecaptchaInterop", modular_headers: true },
          ],
        },
      },
    ],
    "./plugins/withIosCocoaPodsUuidCache.cjs",
    // Compile out the unused pedometer to avoid an iOS motion purpose string.
    ["expo-sensors", { motionPermission: false }],
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    "./plugins/withAndroidReleaseSigning.cjs",
    "./plugins/withAndroidCrashReporting.cjs",
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    // MainActivity mods run in reverse order; extend the tablet-orientation override.
    "./plugins/withAndroidWindowDisplayMetrics.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
  ],
  extra: {
    clubHubUrl: serviceUrl,
    clubWebUrl: resolveClubWebUrl(repoEnv.CLUB_WEB_URL),
    clubStorageScope: serviceUrl
      ? NodeCrypto.createHash("sha256").update(serviceUrl).digest("hex").slice(0, 24)
      : "local",
    appVariant: APP_VARIANT,
    secretsFeatureEnabled: ["1", "true"].includes(
      process.env.T3CODE_FEATURE_SECRETS?.trim().toLowerCase() ?? "",
    ),
    observability: {
      tracesUrl: repoEnv.EXPO_PUBLIC_OTLP_TRACES_URL ?? null,
      tracesDataset: repoEnv.EXPO_PUBLIC_OTLP_TRACES_DATASET ?? null,
      tracesToken: repoEnv.EXPO_PUBLIC_OTLP_TRACES_TOKEN ?? null,
    },
  },
  experiments: {
    // Metro only runs babel-plugin-react-compiler when this is set; see src/reactCompilerCoverage.test.ts.
    reactCompiler: true,
  },
};

export default config;
