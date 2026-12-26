import { readHashParams } from "@t3tools/shared/remote";
import { parseUrl } from "@t3tools/shared/url";
import { useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { Notice } from "../../components/ui/Notice";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { ClubNativeText as Text, ClubTextInput } from "./ClubText";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useWorkspaceEnvironments, useConnectionsReady } from "../../state/workspace";
import {
  pairEnvironment,
  usePairingConfirmation,
} from "../../state/use-remote-environment-registry";
import { presentClubAuthOutcome } from "./clubAccountAlert";
import { useClubAccountAuth } from "./clubAccountAuth";
import { connectClubComputerPairingUrl, readClubSavedEnvironments } from "./clubAccountAutoConnect";
import { useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";
const CLUB_BRAND = "Club";

function ClubBrandMark() {
  return (
    <View style={styles.logoWrap} accessible={false}>
      <Svg width={72} height={72} viewBox="0 0 400 400">
        <Defs>
          <LinearGradient id="clubGateBg" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0%" stopColor="#161e2e" />
            <Stop offset="100%" stopColor="#0d1422" />
          </LinearGradient>
        </Defs>
        <Rect width={400} height={400} rx={90} fill="url(#clubGateBg)" />
        <Path
          d="M5 9 Q3.8 9 3.8 7.2 A2.5 2.5 0 0 1 7.641 5.09 A3 3 0 0 1 13.359 5.09 A2.5 2.5 0 0 1 17.2 7.2 Q17.2 9 16 9 Z"
          fill="#d4aa60"
          transform="translate(200 200) scale(13.5) translate(-11.8 -12.1)"
        />
        <Path
          d="M5 9 V19 A2 2 0 0 0 7 21 H14 A2 2 0 0 0 16 19 V17.5 H17 A3 3 0 0 0 17 11.5 H16 V9"
          fill="none"
          stroke="#d4aa60"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          transform="translate(200 200) scale(13.5) translate(-11.8 -12.1)"
        />
        <Path
          d="M8.6 13.3 V15.8 M12.4 13.3 V15.8"
          fill="none"
          stroke="#d4aa60"
          strokeWidth={1.95}
          strokeLinecap="round"
          transform="translate(200 200) scale(13.5) translate(-11.8 -12.1)"
        />
      </Svg>
    </View>
  );
}

function LoginButton({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
}) {
  const palette = useClubMobilePalette();
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        { backgroundColor: palette.statusRunning, opacity: disabled ? 0.5 : 1 },
      ]}
    >
      <Text style={[styles.buttonLabel, { color: palette.onStatus }]}>{label}</Text>
    </Pressable>
  );
}

export function ClubAccountLoginGate({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const account = useClubAccountAuth();
  const environments = useWorkspaceEnvironments();
  const ready = useConnectionsReady();
  const waiting = usePairingConfirmation();
  const [permission, requestPermission] = useCameraPermissions();
  const [scan, setScan] = useState(false);
  const [manual, setManual] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [register, setRegister] = useState(false);
  const live = useRef(false);
  const local = !account.hubUrl;
  const pair = async (raw: string) => {
    if (live.current) return;
    setScan(false);
    const url = parseUrl(raw);
    if (
      !url ||
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/pair" ||
      !readHashParams(url).get("token")?.trim()
    ) {
      setError(gt("Check the address and pairing code."));
      return;
    }
    live.current = true;
    setBusy(true);
    setError("");
    const result = await pairEnvironment(url.href).catch(() => null);
    setBusy(false);
    live.current = false;
    if (!result?.ok) setError(result?.error ?? gt("Couldn't connect. Try again."));
  };
  const login = async () => {
    setError("");
    const outcome = await account
      .signInAndConnect(readClubSavedEnvironments, connectClubComputerPairingUrl, {
        username: username.trim(),
        password,
        ...(register ? { inviteCode: invite.trim() } : {}),
      })
      .catch(() => null);
    if (!outcome?.ok) {
      setError(outcome?.message ?? gt("Couldn't connect. Try again."));
      return;
    }
    setPassword("");
    setInvite("");
    presentClubAuthOutcome(outcome);
  };
  if (SHOWCASE_ENABLED || account.session || (local && ready && environments.length > 0)) {
    return (
      <>
        {children}
        {waiting ? (
          <OverlayPortal>
            <View style={{ position: "absolute", top: insets.top + 56, left: 16, right: 16 }}>
              <Notice
                floating
                message={[
                  waiting.computerName,
                  gt("Confirm this code on your computer"),
                  waiting.code,
                ]
                  .filter(Boolean)
                  .join("\n")}
                onDismiss={waiting.dismiss}
              />
            </View>
          </OverlayPortal>
        ) : null}
      </>
    );
  }
  const field = (label: string, value: string, update: (text: string) => void, secure = false) => (
    <ClubTextInput
      accessibilityLabel={label}
      autoCapitalize="none"
      autoCorrect={false}
      placeholder={label}
      placeholderTextColor={palette.muted}
      value={value}
      onChangeText={update}
      secureTextEntry={secure}
      style={[
        styles.field,
        { borderColor: palette.hair, color: palette.ink, backgroundColor: palette.surface },
      ]}
    />
  );
  const link = (label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || account.busy}
      onPress={onPress}
      style={{ minHeight: 44, justifyContent: "center" }}
    >
      <Text style={{ color: palette.statusRunning }}>{label}</Text>
    </Pressable>
  );
  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: palette.canvas }}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.container,
          { paddingTop: insets.top + 24, paddingBottom: Math.max(insets.bottom, 24) + 16 },
        ]}
      >
        <View style={styles.content}>
          <ClubBrandMark />
          <Text style={[styles.title, { color: palette.ink }]}>{CLUB_BRAND}</Text>
          {waiting && local ? (
            <>
              <Text style={[styles.subtitle, { color: palette.muted }]}>
                {gt("Confirm this code on your computer")}
              </Text>
              <Text style={[styles.title, { color: palette.ink }]}>{waiting.code}</Text>
            </>
          ) : account.loading || !ready ? (
            <AppActivityIndicator />
          ) : local ? (
            <>
              {scan ? (
                <>
                  <CameraView
                    style={{ width: "100%", aspectRatio: 1 }}
                    barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                    onBarcodeScanned={({ data }) => void pair(data)}
                  />
                  {link(gt("Cancel"), () => setScan(false))}
                </>
              ) : (
                <>
                  <Text style={[styles.subtitle, { color: palette.muted }]}>
                    {gt("On your computer, open Settings → Machines → Pair phone.")}
                  </Text>
                  {manual && (
                    <>
                      {field(gt("Computer address"), address, setAddress)}
                      {field(gt("Pairing code"), code, setCode)}
                    </>
                  )}
                  <LoginButton
                    label={manual ? gt("Connect") : gt("Scan QR code")}
                    disabled={busy || (manual && (!address.trim() || !code.trim()))}
                    onPress={async () => {
                      if (manual) {
                        const base = address.trim().replace(/\/+$/, "");
                        await pair(
                          (base.includes("://") ? "" : "http://") +
                            base +
                            "/pair#token=" +
                            encodeURIComponent(code.trim()),
                        );
                        return;
                      }
                      if (permission?.granted || (await requestPermission()).granted) setScan(true);
                      else setManual(true);
                    }}
                  />
                  {link(manual ? gt("Scan instead") : gt("Enter pairing code"), () => {
                    setManual(!manual);
                    setError("");
                  })}
                </>
              )}
            </>
          ) : (
            <>
              <Text style={[styles.subtitle, { color: palette.muted }]}>{account.hubUrl}</Text>
              {field(gt("Username"), username, setUsername)}
              {field(gt("Password (8 characters or more)"), password, setPassword, true)}
              {register && field(gt("Invitation code"), invite, setInvite)}
              <LoginButton
                label={register ? gt("Create account") : gt("Sign in")}
                onPress={() => void login()}
                disabled={
                  account.busy ||
                  !username.trim() ||
                  password.length < 8 ||
                  (register && !invite.trim())
                }
              />
              {link(register ? gt("Back to sign in") : gt("I have an invitation code"), () => {
                setRegister(!register);
                setError("");
              })}
            </>
          )}
          {error ? (
            <Text
              accessibilityRole="alert"
              style={[styles.errorText, { color: palette.statusFailed }]}
            >
              {error}
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  field: {
    borderRadius: 14,
    width: "100%",
    minHeight: 48,
    paddingHorizontal: 16,
    borderWidth: 1,
    fontSize: 16,
  },
  container: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  content: {
    width: "100%",
    maxWidth: 340,
    alignItems: "center",
    gap: 14,
  },
  logoWrap: {
    marginBottom: 4,
  },
  title: {
    fontSize: 28,
    fontWeight: "700",
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: CLUB_FONT_SIZE.body,
    lineHeight: 22,
    textAlign: "center",
  },
  loadingRow: {
    marginTop: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  button: {
    marginTop: 12,
    width: "100%",
    minHeight: 48,
    paddingHorizontal: 24,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonLabel: {
    fontSize: 16,
    fontWeight: "600",
  },
  errorText: {
    marginTop: 4,
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 18,
    textAlign: "center",
  },
});
