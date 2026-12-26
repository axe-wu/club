// @effect-diagnostics nodeBuiltinImport:off -- 无界面机器运行时分发归档与安装脚本需要读取文件与计算 SHA-256。
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeURL from "node:url";

export const DEFAULT_HEADLESS_RUNTIME_ARCHIVE_PATH = NodeURL.fileURLToPath(
  new URL("../dist/club-server.tar.gz", import.meta.url),
);

export interface HeadlessRuntimeArchive {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly build?: string;
}

export interface HeadlessRuntimeArchiveCache {
  readonly read: () => HeadlessRuntimeArchive | null;
}

export function resolveHeadlessRuntimeArchivePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.HUB_HEADLESS_RUNTIME_ARCHIVE?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_HEADLESS_RUNTIME_ARCHIVE_PATH;
}

export function createHeadlessRuntimeArchiveCache(
  archivePath: string = resolveHeadlessRuntimeArchivePath(),
): HeadlessRuntimeArchiveCache {
  let cached:
    | {
        readonly mtimeMs: number;
        readonly size: number;
        readonly metadataKey: string;
        readonly archive: HeadlessRuntimeArchive;
      }
    | undefined;
  return {
    read() {
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.statSync(archivePath);
      } catch {
        cached = undefined;
        return null;
      }
      if (!stat.isFile()) {
        cached = undefined;
        return null;
      }
      const metadataPath = archivePath + ".json";
      let metadataKey = "";
      try {
        const metadata = NodeFS.statSync(metadataPath);
        metadataKey = [metadata.mtimeMs, metadata.size, metadata.ino].join(":");
      } catch {
        /* Legacy archives have no sidecar. */
      }
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.metadataKey === metadataKey
      ) {
        return cached.archive;
      }
      try {
        const bytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        // A missing or stale sidecar must never authorize an automatic switch.
        let build: string | undefined;
        try {
          const meta = JSON.parse(NodeFS.readFileSync(metadataPath, "utf8"));
          if (
            meta.sha256 === sha256 &&
            Number.isSafeInteger(meta.sequence) &&
            typeof meta.sourceSha === "string" &&
            /^[a-f0-9]{40}$/.test(meta.sourceSha) &&
            typeof meta.schema === "string" &&
            /^[a-f0-9]{64}$/.test(meta.schema)
          )
            build = JSON.stringify({
              sequence: meta.sequence,
              sourceSha: meta.sourceSha,
              schema: meta.schema,
            });
        } catch {
          /* Legacy archives remain downloadable for manual installation. */
        }
        const archive: HeadlessRuntimeArchive = { bytes, sha256, ...(build ? { build } : {}) };
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, metadataKey, archive };
        return archive;
      } catch {
        cached = undefined;
        return null;
      }
    },
  };
}

function normalizeHttpBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  return parsed.href.replace(/\/+$/, "");
}

function hubBaseUrlFromResource(resourceUrl: string | undefined): string | null {
  const normalized = normalizeHttpBaseUrl(resourceUrl);
  if (!normalized) return null;
  return normalized.replace(/\/api\/hub$/, "");
}

function singleHeaderValue(value: string | readonly string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const first = raw.split(",", 1)[0]?.trim();
  return first && first.length > 0 ? first : null;
}

// 仅接受纯 host[:port]（含 IPv4 / 域名 / [IPv6]），防止 X-Forwarded-Host 注入路径、userinfo 或换行符。
function sanitizeHostHeader(raw: string | null): string | null {
  if (!raw) return null;
  if (/[/?#@\\\s]/.test(raw)) return null;
  const parsed = URL.parse(`http://${raw}`);
  if (!parsed || parsed.pathname !== "/" || parsed.username || parsed.password) return null;
  if (parsed.host.toLowerCase() !== raw.toLowerCase()) return null;
  return parsed.host;
}

export function resolvePublicHubBaseUrl(
  request: Pick<NodeHttp.IncomingMessage, "headers" | "url">,
  options?: { readonly publicHubBaseUrl?: string; readonly hubResource?: string },
): string {
  const configured =
    normalizeHttpBaseUrl(options?.publicHubBaseUrl) ?? hubBaseUrlFromResource(options?.hubResource);
  if (configured) return configured;

  const forwardedProto = singleHeaderValue(request.headers["x-forwarded-proto"]);
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  const host =
    sanitizeHostHeader(singleHeaderValue(request.headers["x-forwarded-host"])) ??
    sanitizeHostHeader(singleHeaderValue(request.headers.host)) ??
    "127.0.0.1:4300";
  const rawUrl = request.url ?? "/";
  const prefix = rawUrl.startsWith("/club/") ? "/club" : "";
  return normalizeHttpBaseUrl(`${proto}://${host}${prefix}`) ?? "http://127.0.0.1:4300";
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

// Node 22.13 already imports sqlite, but the database client needs the newer API.
const nodePreflight =
  "const [major,minor]=process.versions.node.split('.').map(Number); if (!(major>=24 || major===23 && minor>=11 || major===22 && minor>=16)) process.exit(1); import('node:sqlite').catch(()=>process.exit(1))";

export function renderPosixHeadlessInstallScript(hubBaseUrl: string): string {
  const safeHubUrl = escapePosixSingleQuoted(hubBaseUrl.replace(/\/+$/, ""));
  return `#!/bin/sh
set -eu

HUB_URL='${safeHubUrl}'
HUB_URL="\${HUB_URL%/}"
ENROLL_CODE="\${CLUB_ENROLL_CODE:-}"
if [ -n "\${CLUB_HEADLESS_DIR:-}" ]; then
  INSTALL_DIR="$CLUB_HEADLESS_DIR"
elif [ -n "\${HOME:-}" ]; then
  INSTALL_DIR="$HOME/.club/headless"
else
  printf '[club] ERROR: HOME is not set; set CLUB_HEADLESS_DIR explicitly.\\n' >&2
  exit 1
fi
CONFIRMED_MARKER=".hub-confirmed"
CONNECT_WAIT_SECONDS="\${CLUB_HEADLESS_CONNECT_WAIT_SECONDS:-15}"
case "$CONNECT_WAIT_SECONDS" in
  ''|*[!0-9]*|0) CONNECT_WAIT_SECONDS=15 ;;
esac

fail() {
  printf '[club] ERROR: %s\\n' "$1" >&2
  exit 1
}

info() {
  printf '[club] %s\\n' "$1"
}

is_positive_int() {
  case "$1" in
    ''|*[!0-9]*|0) return 1 ;;
    *) return 0 ;;
  esac
}

is_our_server_pid() {
  _pid="$1"
  is_positive_int "$_pid" || return 1
  kill -0 "$_pid" 2>/dev/null || return 1
  _cmd=""
  if [ -r "/proc/$_pid/cmdline" ]; then
    _cmd="$(tr '\\0' ' ' < "/proc/$_pid/cmdline" 2>/dev/null || true)"
  elif command -v ps >/dev/null 2>&1; then
    _cmd="$(ps -p "$_pid" -o args= 2>/dev/null || true)"
  fi
  case "$_cmd" in
    *"$INSTALL_DIR/runtime/dist/bin.mjs"*) return 0 ;;
    *) return 1 ;;
  esac
}

command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v tar >/dev/null 2>&1 || fail "tar is required."
NODE_BIN="$(command -v node 2>/dev/null || true)"
[ -n "$NODE_BIN" ] || fail "Node.js 22.16+ is required. Install Node.js LTS from https://nodejs.org and re-run this command."
NPM_BIN="$(command -v npm 2>/dev/null || true)"
[ -n "$NPM_BIN" ] || fail "npm is required alongside Node.js."

if ! "$NODE_BIN" -e "${nodePreflight}" >/dev/null 2>&1; then
  NODE_VER="$("$NODE_BIN" -v 2>/dev/null || printf unknown)"
  fail "Node.js 22.16+ (with built-in node:sqlite) is required; found $NODE_VER. Upgrade Node.js and re-run this command."
fi

is_valid_data_rel() {
  case "$1" in
    data) return 0 ;;
    data/owners/*)
      _suffix="\${1#data/owners/}"
      case "$_suffix" in
        ''|*/*|*[!0-9a-f]*) return 1 ;;
        *) [ "\${#_suffix}" -eq 32 ] ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

owner_data_rel_for_user() {
  _key="$("$NODE_BIN" -e 'const crypto = require("node:crypto"); process.stdout.write(crypto.createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 32));' "$1")"
  printf 'data/owners/%s' "$_key"
}

write_atomic_config() {
  _hub_url="$1"
  _user_id="$2"
  _data_rel="$3"
  "$NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const [configPath, hubUrl, userIdRaw, dataRel] = process.argv.slice(1);
const token = fs.readFileSync(0, "utf8").trim();
if (!/^https?:\\/\\//i.test(hubUrl)) process.exit(1);
if (!/^[A-Za-z0-9._~+\\/-]+=*$/.test(token)) process.exit(1);
const userId = userIdRaw.length > 0 ? userIdRaw : null;
const ownerMatch = /^data\\/owners\\/([0-9a-f]{32})$/.exec(dataRel);
if (dataRel !== "data" && !ownerMatch) process.exit(1);
if (ownerMatch) {
  if (!userId) process.exit(1);
  const expected = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  if (ownerMatch[1] !== expected) process.exit(1);
}
const tmpPath = configPath + ".tmp." + process.pid;
const payload = JSON.stringify({ version: 1, hubUrl, token, userId, dataRel }, null, 2) + "\\n";
const fd = fs.openSync(tmpPath, "w", 0o600);
try {
  fs.writeFileSync(fd, payload, "utf8");
  fs.fsyncSync(fd);
} finally {
  fs.closeSync(fd);
}
fs.chmodSync(tmpPath, 0o600);
fs.renameSync(tmpPath, configPath);
' "$CONFIG_FILE" "$_hub_url" "$_user_id" "$_data_rel" || fail "Failed to write atomic Club headless configuration."
}

read_validated_config() {
  "$NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const [configPath] = process.argv.slice(1);
if (!fs.existsSync(configPath)) process.exit(2);
const j = JSON.parse(fs.readFileSync(configPath, "utf8"));
if (!j || typeof j !== "object") process.exit(1);
if (typeof j.hubUrl !== "string" || !/^https?:\\/\\//i.test(j.hubUrl)) process.exit(1);
if (typeof j.token !== "string" || !/^[A-Za-z0-9._~+\\/-]+=*$/.test(j.token)) process.exit(1);
if (typeof j.dataRel !== "string") process.exit(1);
const ownerMatch = /^data\\/owners\\/([0-9a-f]{32})$/.exec(j.dataRel);
if (j.dataRel !== "data" && !ownerMatch) process.exit(1);
const userId = typeof j.userId === "string" && j.userId.trim().length > 0 ? j.userId.trim() : "";
if (ownerMatch) {
  if (!userId) process.exit(1);
  const expected = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  if (ownerMatch[1] !== expected) process.exit(1);
}
process.stdout.write(j.hubUrl + "\\n" + userId + "\\n" + j.dataRel + "\\n" + j.token);
' "$CONFIG_FILE"
}

umask 077
mkdir -p "$INSTALL_DIR"
# Install and restart may use different symlinks for the same directory.
INSTALL_DIR="$(CDPATH= cd -- "$INSTALL_DIR" && pwd -P)"
RUNTIME_DIR="$INSTALL_DIR/runtime"
CONFIG_FILE="$INSTALL_DIR/config.json"
LEGACY_DATA_DIR_FILE="$INSTALL_DIR/data-dir"
LEGACY_TOKEN_FILE="$INSTALL_DIR/hub-token"
LEGACY_HUB_URL_FILE="$INSTALL_DIR/hub-url"
LEGACY_USER_ID_FILE="$INSTALL_DIR/hub-user-id"
PID_FILE="$INSTALL_DIR/server.pid"
LOG_FILE="$INSTALL_DIR/server.log"

HAS_VALID_CONFIG=0
PREV_USER_ID=""
PREV_DATA_REL=""
PREV_TOKEN=""
if [ -f "$CONFIG_FILE" ]; then
  if _cfg_snapshot="$(read_validated_config 2>/dev/null)"; then
    HAS_VALID_CONFIG=1
    PREV_USER_ID="$(printf '%s\\n' "$_cfg_snapshot" | sed -n '2p')"
    PREV_DATA_REL="$(printf '%s\\n' "$_cfg_snapshot" | sed -n '3p')"
    PREV_TOKEN="$(printf '%s\\n' "$_cfg_snapshot" | sed -n '4p')"
  fi
else
  if [ -f "$LEGACY_DATA_DIR_FILE" ]; then
    _cand="$(tr -d '\\r\\n' < "$LEGACY_DATA_DIR_FILE" 2>/dev/null || true)"
    if is_valid_data_rel "$_cand"; then
      PREV_DATA_REL="$_cand"
    fi
  fi
  if [ -f "$LEGACY_USER_ID_FILE" ]; then
    PREV_USER_ID="$(tr -d '\\r\\n' < "$LEGACY_USER_ID_FILE" 2>/dev/null || true)"
  fi
fi

if [ -n "$ENROLL_CODE" ]; then
  info "Authorizing this machine with Club Hub..."
  ENROLL_PAYLOAD="$(CLUB_ENROLL_CODE="$ENROLL_CODE" "$NODE_BIN" -e 'process.stdout.write(JSON.stringify({ code: process.env.CLUB_ENROLL_CODE || "" }))')"
  ENROLL_RESP_FILE="$INSTALL_DIR/enroll-response.tmp"
  rm -f "$ENROLL_RESP_FILE"
  HTTP_CODE="$(curl -sS -o "$ENROLL_RESP_FILE" -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data "$ENROLL_PAYLOAD" "$HUB_URL/api/hub/computers/enroll" || printf '000')"
  if [ "$HTTP_CODE" != "200" ]; then
    ERR_MSG="$("$NODE_BIN" -e 'const fs = require("node:fs"); try { const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(j.error || j.message || ""); } catch {}' "$ENROLL_RESP_FILE" 2>/dev/null || true)"
    rm -f "$ENROLL_RESP_FILE"
    if [ -n "$ERR_MSG" ]; then
      fail "$ERR_MSG (HTTP $HTTP_CODE)"
    fi
    fail "Machine enrollment failed (HTTP $HTTP_CODE). Generate a new command in Club -> Add machine and try again."
  fi
  ENROLL_PARSED="$("$NODE_BIN" -e '
const fs = require("node:fs");
const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (typeof j.token !== "string" || !/^[A-Za-z0-9._~+\\/-]+=*$/.test(j.token)) process.exit(2);
if (typeof j.userId !== "string" || j.userId.trim().length === 0) process.exit(3);
process.stdout.write(j.userId.trim() + "\\n" + j.token);
' "$ENROLL_RESP_FILE")" || {
    _parse_rc=$?
    rm -f "$ENROLL_RESP_FILE"
    if [ "$_parse_rc" -eq 3 ]; then
      fail "Club Hub returned an enrollment response without a valid userId."
    fi
    fail "Club Hub returned an invalid enrollment token."
  }
  rm -f "$ENROLL_RESP_FILE"
  ENROLL_USER_ID="$(printf '%s\\n' "$ENROLL_PARSED" | sed -n '1p')"
  HUB_TOKEN="$(printf '%s\\n' "$ENROLL_PARSED" | sed -n '2p')"
  OWNER_DATA_REL="$(owner_data_rel_for_user "$ENROLL_USER_ID")"
  if [ -n "$PREV_USER_ID" ] && [ "$PREV_USER_ID" = "$ENROLL_USER_ID" ]; then
    if [ -n "$PREV_DATA_REL" ]; then
      DATA_REL="$PREV_DATA_REL"
    elif [ -d "$INSTALL_DIR/data/userdata" ] && [ ! -d "$INSTALL_DIR/$OWNER_DATA_REL" ]; then
      DATA_REL="data"
    else
      DATA_REL="$OWNER_DATA_REL"
    fi
  else
    DATA_REL="$OWNER_DATA_REL"
    if [ -n "$PREV_USER_ID" ] || [ -d "$INSTALL_DIR/data/userdata" ]; then
      info "Switching to an isolated data directory for this Club account (existing account data is preserved separately)..."
    fi
  fi
  mkdir -p "$INSTALL_DIR/$DATA_REL"
  printf '%s' "$HUB_TOKEN" | write_atomic_config "$HUB_URL" "$ENROLL_USER_ID" "$DATA_REL"
elif [ -f "$CONFIG_FILE" ]; then
  info "Reusing existing Club machine configuration in $CONFIG_FILE..."
  if [ "$HAS_VALID_CONFIG" -ne 1 ]; then
    fail "Stored configuration in $CONFIG_FILE is incomplete or corrupted. Generate a fresh command in Club -> Add machine."
  fi
  HUB_TOKEN="$PREV_TOKEN"
  EXISTING_USER_ID="$PREV_USER_ID"
  DATA_REL="$PREV_DATA_REL"
  mkdir -p "$INSTALL_DIR/$DATA_REL"
  printf '%s' "$HUB_TOKEN" | write_atomic_config "$HUB_URL" "$EXISTING_USER_ID" "$DATA_REL"
elif [ -s "$LEGACY_TOKEN_FILE" ]; then
  info "Migrating legacy Club machine credentials to $CONFIG_FILE..."
  HUB_TOKEN="$(tr -d '\\r\\n' < "$LEGACY_TOKEN_FILE")"
  case "$HUB_TOKEN" in
    ''|*[!A-Za-z0-9._~+/=-]*) fail "Stored token in $LEGACY_TOKEN_FILE is malformed. Generate a fresh command in Club -> Add machine." ;;
  esac
  if [ -n "$PREV_DATA_REL" ]; then
    DATA_REL="$PREV_DATA_REL"
  elif [ -n "$PREV_USER_ID" ]; then
    _owner_rel="$(owner_data_rel_for_user "$PREV_USER_ID")"
    if [ -d "$INSTALL_DIR/$_owner_rel" ]; then
      DATA_REL="$_owner_rel"
    else
      DATA_REL="data"
    fi
  else
    DATA_REL="data"
  fi
  mkdir -p "$INSTALL_DIR/$DATA_REL"
  printf '%s' "$HUB_TOKEN" | write_atomic_config "$HUB_URL" "$PREV_USER_ID" "$DATA_REL"
else
  fail "CLUB_ENROLL_CODE is missing. Copy a fresh command from Club -> Add machine."
fi

DATA_DIR="$INSTALL_DIR/$DATA_REL"

info "Downloading Club headless runtime..."
ARCHIVE_TMP="$INSTALL_DIR/runtime.tar.gz.tmp"
HEADERS_TMP="$INSTALL_DIR/runtime.headers.tmp"
STAGE_DIR="$INSTALL_DIR/runtime.next"
rm -rf "$ARCHIVE_TMP" "$HEADERS_TMP" "$STAGE_DIR"
mkdir -p "$STAGE_DIR"

if ! printf 'header = "Authorization: Bearer %s"\\n' "$HUB_TOKEN" | curl -fsSL -D "$HEADERS_TMP" -K - -o "$ARCHIVE_TMP" "$HUB_URL/api/hub/computers/runtime.tar.gz"; then
  rm -f "$ARCHIVE_TMP" "$HEADERS_TMP"
  fail "Failed to download Club headless runtime from $HUB_URL. Your machine credentials are already saved; retry with: curl -fsSL '$HUB_URL/api/hub/computers/install.sh' | sh"
fi

if ! "$NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const headers = fs.readFileSync(process.argv[1], "utf8");
const matches = [...headers.matchAll(/^x-club-runtime-sha256:\\s*([0-9a-f]{64})\\s*$/gim)];
const expected = matches.at(-1)?.[1]?.toLowerCase();
if (!expected) process.exit(1);
const actual = crypto.createHash("sha256").update(fs.readFileSync(process.argv[2])).digest("hex");
if (actual !== expected) {
  console.error(\`Runtime archive checksum mismatch (expected \${expected}, got \${actual})\`);
  process.exit(1);
}
' "$HEADERS_TMP" "$ARCHIVE_TMP"; then
  rm -f "$ARCHIVE_TMP" "$HEADERS_TMP"
  fail "Downloaded runtime archive failed integrity verification."
fi
rm -f "$HEADERS_TMP"

tar -xzf "$ARCHIVE_TMP" -C "$STAGE_DIR"
"$NODE_BIN" -e 'const fs=require("node:fs");process.stdout.write(require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$ARCHIVE_TMP" > "$STAGE_DIR/.archive-sha256"
rm -f "$ARCHIVE_TMP"

info "Installing runtime dependencies for $(uname -s)/$(uname -m)..."
if ! (cd "$STAGE_DIR" && "$NPM_BIN" install --omit=dev --ignore-scripts --engine-strict=false --no-audit --no-fund --loglevel=error); then
  rm -rf "$STAGE_DIR"
  fail "npm install failed. Your machine credentials are already saved; fix network/npm settings and retry with: curl -fsSL '$HUB_URL/api/hub/computers/install.sh' | sh"
fi

if [ -f "$STAGE_DIR/apply-overlays.mjs" ]; then
  "$NODE_BIN" "$STAGE_DIR/apply-overlays.mjs"
fi

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(tr -d '\\r\\n' < "$PID_FILE" 2>/dev/null || true)"
  if is_our_server_pid "$OLD_PID"; then
    info "Stopping previous Club headless process (PID $OLD_PID)..."
    kill "$OLD_PID" 2>/dev/null || true
    i=0
    while [ "$i" -lt 5 ] && is_our_server_pid "$OLD_PID"; do
      sleep 1
      i=$((i + 1))
    done
    if is_our_server_pid "$OLD_PID"; then fail "Previous process is still stopping. Retry later."; fi
  fi
fi

# Restore any interrupted database switch before discarding the snapshot.
if [ -f "$INSTALL_DIR/.auto-switch" ] && [ -d "$INSTALL_DIR/.db-backup" ]; then
  "$NODE_BIN" "$INSTALL_DIR/club-supervisor.mjs" "$RUNTIME_DIR/dist/bin.mjs" --restore-only
fi
rm -rf "$INSTALL_DIR/.db-backup"
# Recover the last known good runtime before taking a manual rollback copy.
if [ -f "$INSTALL_DIR/.auto-switch" ] && [ -f "$INSTALL_DIR/runtime.auto-prev/dist/bin.mjs" ]; then
  rm -rf "$RUNTIME_DIR"
  mv "$INSTALL_DIR/runtime.auto-prev" "$RUNTIME_DIR"
fi
rm -f "$INSTALL_DIR/.auto-switch"
OLD_RUNTIME="$INSTALL_DIR/runtime.prev"
if [ -d "$RUNTIME_DIR" ]; then
  if [ -f "$RUNTIME_DIR/$CONFIRMED_MARKER" ] || [ ! -d "$OLD_RUNTIME" ]; then
    rm -rf "$OLD_RUNTIME"
    mv "$RUNTIME_DIR" "$OLD_RUNTIME"
  else
    rm -rf "$RUNTIME_DIR"
  fi
fi
mv "$STAGE_DIR" "$RUNTIME_DIR"
rm -f "$INSTALL_DIR/.auto-rejected"
rm -rf "$INSTALL_DIR/runtime.auto-prev"
if [ -f "$RUNTIME_DIR/dist/club-supervisor.mjs" ]; then
  cp "$RUNTIME_DIR/dist/club-supervisor.mjs" "$INSTALL_DIR/club-supervisor.mjs"
fi

printf '%s' "$NODE_BIN" > "$INSTALL_DIR/node-bin"

cat > "$INSTALL_DIR/start.sh" <<'EOF'
#!/bin/sh
set -eu
INSTALL_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
NODE_BIN="$(tr -d '\r\n' < "$INSTALL_DIR/node-bin" 2>/dev/null || true)"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
fi
CONFIG_FILE="$INSTALL_DIR/config.json"
RUNTIME_TOKENS_DIR="$INSTALL_DIR/.runtime-tokens"
RUNTIME_TOKEN_FILE="$RUNTIME_TOKENS_DIR/token.$$"
RESOLVED="$("$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [configPath, tokensDir, runtimeTokenPath] = process.argv.slice(1);
if (!fs.existsSync(configPath)) {
  console.error("[club] ERROR: Missing headless config at " + configPath + ". Re-run install command.");
  process.exit(1);
}
let j;
try {
  j = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch {
  console.error("[club] ERROR: Corrupted headless config at " + configPath + ". Re-run install command.");
  process.exit(1);
}
if (
  !j ||
  typeof j !== "object" ||
  typeof j.hubUrl !== "string" ||
  !/^https?:\\/\\//i.test(j.hubUrl) ||
  typeof j.token !== "string" ||
  !/^[A-Za-z0-9._~+\\/-]+=*$/.test(j.token) ||
  typeof j.dataRel !== "string"
) {
  console.error("[club] ERROR: Incomplete headless config at " + configPath + ". Refusing to start.");
  process.exit(1);
}
const ownerMatch = /^data\\/owners\\/([0-9a-f]{32})$/.exec(j.dataRel);
if (j.dataRel !== "data" && !ownerMatch) {
  console.error("[club] ERROR: Invalid data directory in " + configPath + ". Refusing to start.");
  process.exit(1);
}
if (ownerMatch) {
  const userId = typeof j.userId === "string" ? j.userId.trim() : "";
  const expected = userId ? crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32) : "";
  if (!expected || ownerMatch[1] !== expected) {
    console.error("[club] ERROR: Owner/data directory mismatch in " + configPath + ". Refusing to start.");
    process.exit(1);
  }
}
fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(tokensDir, 0o700); } catch {}
for (const name of fs.readdirSync(tokensDir)) {
  const match = /^token\\.(\\d+)$/.exec(name);
  if (!match) continue;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) continue;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === "ESRCH") {
      try { fs.unlinkSync(path.join(tokensDir, name)); } catch {}
    }
  }
}
const tmp = runtimeTokenPath + ".tmp." + process.pid;
const fd = fs.openSync(tmp, "w", 0o600);
try {
  fs.writeFileSync(fd, j.token, "utf8");
  fs.fsyncSync(fd);
} finally {
  fs.closeSync(fd);
}
fs.chmodSync(tmp, 0o600);
fs.renameSync(tmp, runtimeTokenPath);
process.stdout.write(j.hubUrl + "\\n" + j.dataRel);
' "$CONFIG_FILE" "$RUNTIME_TOKENS_DIR" "$RUNTIME_TOKEN_FILE")"
HUB_URL_CFG="$(printf '%s\n' "$RESOLVED" | sed -n '1p')"
DATA_REL="$(printf '%s\n' "$RESOLVED" | sed -n '2p')"
if [ -z "$HUB_URL_CFG" ] || [ -z "$DATA_REL" ]; then
  printf '[club] ERROR: Failed to load headless config from %s.\n' "$CONFIG_FILE" >&2
  exit 1
fi
DATA_DIR="$INSTALL_DIR/$DATA_REL"
mkdir -p "$DATA_DIR"
export CLUB_HUB_URL="$HUB_URL_CFG"
export CLUB_HUB_TOKEN_FILE="$RUNTIME_TOKEN_FILE"
if [ -f "$INSTALL_DIR/club-supervisor.mjs" ] && { [ -f "$INSTALL_DIR/runtime/dist/club-build.json" ] || [ -f "$INSTALL_DIR/.auto-switch" ]; }; then
  exec "$NODE_BIN" "$INSTALL_DIR/club-supervisor.mjs" "$INSTALL_DIR/runtime/dist/bin.mjs" serve --quiet --host 127.0.0.1 --base-dir "$DATA_DIR"
fi
exec "$NODE_BIN" "$INSTALL_DIR/runtime/dist/bin.mjs" serve --quiet --host 127.0.0.1 --base-dir "$DATA_DIR"
EOF
chmod 700 "$INSTALL_DIR/start.sh"

cat > "$INSTALL_DIR/stop.sh" <<'EOF'
#!/bin/sh
set -eu
INSTALL_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
PID_FILE="$INSTALL_DIR/server.pid"
if [ ! -f "$PID_FILE" ]; then
  printf '[club] Not running.\n'
  exit 0
fi
PID="$(tr -d '\r\n' < "$PID_FILE" 2>/dev/null || true)"
case "$PID" in
  ''|*[!0-9]*|0)
    rm -f "$PID_FILE"
    printf '[club] Cleared invalid PID file.\n'
    exit 0
    ;;
esac
if kill -0 "$PID" 2>/dev/null; then
  CMD=""
  if [ -r "/proc/$PID/cmdline" ]; then
    CMD="$(tr '\\0' ' ' < "/proc/$PID/cmdline" 2>/dev/null || true)"
  elif command -v ps >/dev/null 2>&1; then
    CMD="$(ps -p "$PID" -o args= 2>/dev/null || true)"
  fi
  case "$CMD" in
    *"$INSTALL_DIR/runtime/dist/bin.mjs"*)
      kill "$PID"
      rm -f "$INSTALL_DIR/.runtime-tokens/token.$PID"
      printf '[club] Stopped PID %s.\n' "$PID"
      ;;
    *)
      printf '[club] Skipping PID %s (process does not match this Club installation).\n' "$PID"
      ;;
  esac
else
  rm -f "$INSTALL_DIR/.runtime-tokens/token.$PID"
fi
rm -f "$PID_FILE"
EOF
chmod 700 "$INSTALL_DIR/stop.sh"

cat > "$INSTALL_DIR/restart.sh" <<'EOF'
#!/bin/sh
set -eu
INSTALL_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
PID_FILE="$INSTALL_DIR/server.pid"
LOG_FILE="$INSTALL_DIR/server.log"
"$INSTALL_DIR/stop.sh" >/dev/null 2>&1 || true
nohup "$INSTALL_DIR/start.sh" >> "$LOG_FILE" 2>&1 < /dev/null &
SERVER_PID=$!
printf '%s\n' "$SERVER_PID" > "$PID_FILE"
sleep 2
if ! kill -0 "$SERVER_PID" 2>/dev/null; then
  printf '[club] ERROR: Club headless server exited unexpectedly. Recent logs:\n' >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  exit 1
fi
printf '[club] Running (PID %s).\n' "$SERVER_PID"
EOF
chmod 700 "$INSTALL_DIR/restart.sh"

LOG_OFFSET=0
if [ -f "$LOG_FILE" ]; then
  LOG_OFFSET="$(wc -c < "$LOG_FILE" | tr -d ' ')"
fi

info "Starting Club headless server in background..."
nohup "$INSTALL_DIR/start.sh" >> "$LOG_FILE" 2>&1 < /dev/null &
SERVER_PID=$!
printf '%s\\n' "$SERVER_PID" > "$PID_FILE"

CONNECTED=0
REJECTED=0
i=0
while [ "$i" -lt "$CONNECT_WAIT_SECONDS" ]; do
  sleep 1
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    if [ -d "$OLD_RUNTIME" ]; then
      rm -rf "$RUNTIME_DIR"
      mv "$OLD_RUNTIME" "$RUNTIME_DIR"
    fi
    printf '[club] ERROR: Club headless server exited unexpectedly. Recent logs:\\n' >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    exit 1
  fi
  NEW_LOG="$("$NODE_BIN" -e '
const fs = require("node:fs");
try {
  const buf = fs.readFileSync(process.argv[1]);
  const off = Number(process.argv[2]) || 0;
  process.stdout.write(buf.subarray(Math.min(off, buf.length)).toString("utf8"));
} catch {}
' "$LOG_FILE" "$LOG_OFFSET" 2>/dev/null || true)"
  case "$NEW_LOG" in
    *"Hub 拒绝 Node 请求"*)
      REJECTED=1
      break
      ;;
    *"Club Hub 节点已连接"*)
      CONNECTED=1
      break
      ;;
  esac
  i=$((i + 1))
done

if [ "$REJECTED" -eq 1 ]; then
  "$INSTALL_DIR/stop.sh" >/dev/null 2>&1 || true
  if [ -d "$OLD_RUNTIME" ]; then
    rm -rf "$RUNTIME_DIR"
    mv "$OLD_RUNTIME" "$RUNTIME_DIR"
  fi
  printf '[club] ERROR: Club Hub rejected this machine registration. Recent logs:\\n' >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  exit 1
fi

if [ "$CONNECTED" -eq 1 ]; then
  printf 'confirmed\\n' > "$RUNTIME_DIR/$CONFIRMED_MARKER"
  rm -rf "$OLD_RUNTIME"
  rm -f "$LEGACY_TOKEN_FILE" "$LEGACY_HUB_URL_FILE" "$LEGACY_USER_ID_FILE" "$LEGACY_DATA_DIR_FILE" "$INSTALL_DIR/.runtime-token"
  info "Connected! This machine is now running (PID $SERVER_PID) and will appear automatically under your Club account."
else
  info "Running (PID $SERVER_PID). Connecting to Club Hub in the background. Check logs if it does not appear within a few seconds."
  if [ -d "$OLD_RUNTIME" ]; then
    info "Previous confirmed runtime kept at $OLD_RUNTIME until Hub registration is confirmed."
  fi
fi
info "Logs:    $LOG_FILE"
info "Stop:    $INSTALL_DIR/stop.sh"
info "Restart: $INSTALL_DIR/restart.sh"
`;
}

const windowsRuntimePaths = `$NodeExe = '__CLUB_NODE_EXE__'
if (-not (Test-Path $NodeExe)) { $NodeExe = (Get-Command node).Source }
$ConfigFile = Join-Path $InstallDir 'config.json'
$RuntimeTokensDir = Join-Path $InstallDir '.runtime-tokens'`;

const windowsRuntimeToken = `New-Item -ItemType Directory -Force -Path $RuntimeTokensDir | Out-Null
$CurrentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (-not $CurrentSid) { Write-Error "[club] ERROR: Could not resolve Windows user SID to secure token files."; exit 1 }
& icacls $RuntimeTokensDir /inheritance:r /grant:r "*$($CurrentSid):(OI)(CI)F" *> $null
if ($LASTEXITCODE -ne 0) { Write-Error "[club] ERROR: Could not restrict ACL on $RuntimeTokensDir (icacls exit $LASTEXITCODE)."; exit 1 }
$RuntimeTokenFile = Join-Path $RuntimeTokensDir ("token." + $PID + "." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
if (-not (Test-Path $ConfigFile)) { Write-Error "[club] ERROR: Missing headless config at $ConfigFile."; exit 1 }
try { $Cfg = Get-Content -Raw -Path $ConfigFile | ConvertFrom-Json } catch { Write-Error "[club] ERROR: Corrupted headless config at $ConfigFile."; exit 1 }
$HubUrlVal = if ($Cfg -and $Cfg.hubUrl) { ([string]$Cfg.hubUrl).Trim() } else { '' }
$TokenVal = if ($Cfg -and $Cfg.token) { ([string]$Cfg.token).Trim() } else { '' }
$DataRel = if ($Cfg -and $Cfg.dataRel) { ([string]$Cfg.dataRel).Trim() } else { '' }
$UserIdVal = if ($Cfg -and $Cfg.userId) { ([string]$Cfg.userId).Trim() } else { '' }
if ($HubUrlVal -notmatch '^https?://' -or $TokenVal -notmatch '^[A-Za-z0-9._~+/-]+=*$' -or -not (($DataRel -eq 'data') -or ($DataRel -match '^data/owners/[0-9a-f]{32}$'))) {
  Write-Error "[club] ERROR: Incomplete or invalid headless config at $ConfigFile. Refusing to start."
  exit 1
}
if ($DataRel -match '^data/owners/([0-9a-f]{32})$') {
  if (-not $UserIdVal) { Write-Error "[club] ERROR: Missing owner userId in $ConfigFile. Refusing to start."; exit 1 }
  $Sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $Hex = ([System.BitConverter]::ToString($Sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($UserIdVal))).Replace('-', '').ToLowerInvariant()).Substring(0, 32)
  } finally { $Sha.Dispose() }
  if ("data/owners/$Hex" -ne $DataRel) { Write-Error "[club] ERROR: Owner/data directory mismatch in $ConfigFile. Refusing to start."; exit 1 }
}
$TmpTok = "$RuntimeTokenFile.tmp.$PID"
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try {
  [System.IO.File]::WriteAllText($TmpTok, '', $Utf8NoBom)
  & icacls $TmpTok /inheritance:r /grant:r "*$($CurrentSid):(F)" *> $null
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -Force -ErrorAction SilentlyContinue $TmpTok
    Write-Error "[club] ERROR: Could not restrict ACL on $TmpTok (icacls exit $LASTEXITCODE). Refusing to start."
    exit 1
  }
  [System.IO.File]::WriteAllText($TmpTok, $TokenVal, $Utf8NoBom)
  [System.IO.File]::Move($TmpTok, $RuntimeTokenFile)
} catch {
  Remove-Item -Force -ErrorAction SilentlyContinue $TmpTok
  throw
}`;

export function renderWindowsHeadlessInstallScript(hubBaseUrl: string): string {
  const safeHubUrl = escapePowerShellSingleQuoted(hubBaseUrl.replace(/\/+$/, ""));
  return `$ErrorActionPreference = 'Stop'

$HubUrl = '${safeHubUrl}'
$EnrollCode = $env:CLUB_ENROLL_CODE
$BaseHome = if ($HOME) { $HOME } else { $env:USERPROFILE }
if (-not $env:CLUB_HEADLESS_DIR -and -not $BaseHome) {
  Write-Error '[club] HOME/USERPROFILE is not set; set CLUB_HEADLESS_DIR explicitly.'
  exit 1
}
$InstallDir = if ($env:CLUB_HEADLESS_DIR) { $env:CLUB_HEADLESS_DIR } else { Join-Path $BaseHome '.club\\headless' }
$RuntimeDir = Join-Path $InstallDir 'runtime'
$ConfigFile = Join-Path $InstallDir 'config.json'
$RuntimeTokensDir = Join-Path $InstallDir '.runtime-tokens'
$LegacyDataDirFile = Join-Path $InstallDir 'data-dir'
$LegacyTokenFile = Join-Path $InstallDir 'hub-token'
$LegacyHubUrlFile = Join-Path $InstallDir 'hub-url'
$LegacyUserIdFile = Join-Path $InstallDir 'hub-user-id'
$PidFile = Join-Path $InstallDir 'server.pid'
$TokenRecordFile = Join-Path $InstallDir 'server.token-file'
$LogFile = Join-Path $InstallDir 'server.log'
$ErrLogFile = Join-Path $InstallDir 'server.err.log'
$ConfirmedMarker = '.hub-confirmed'
$ConnectWaitSeconds = 15
if ($env:CLUB_HEADLESS_CONNECT_WAIT_SECONDS -and $env:CLUB_HEADLESS_CONNECT_WAIT_SECONDS -match '^\\d+$' -and [int]$env:CLUB_HEADLESS_CONNECT_WAIT_SECONDS -gt 0) {
  $ConnectWaitSeconds = [int]$env:CLUB_HEADLESS_CONNECT_WAIT_SECONDS
}

function Set-RestrictedOwnerAcl([string]$Path, [bool]$IsDirectory = $false, [bool]$DeleteOnFailure = $false) {
  $CurrentSid = $null
  try {
    $CurrentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  } catch {
    Fail "Could not resolve current Windows user SID to secure $($Path): $($_.Exception.Message)"
  }
  if (-not $CurrentSid) {
    Fail "Could not resolve current Windows user SID to secure $Path."
  }
  $Grant = if ($IsDirectory) { "*$($CurrentSid):(OI)(CI)F" } else { "*$($CurrentSid):(F)" }
  & icacls $Path /inheritance:r /grant:r $Grant *> $null
  if ($LASTEXITCODE -ne 0) {
    if ($DeleteOnFailure -and -not $IsDirectory) { Remove-Item -Force -ErrorAction SilentlyContinue $Path }
    Fail "Could not restrict ACL on $Path (icacls exit $LASTEXITCODE). Refusing to continue."
  }
}

function Write-AtomicFile([string]$Path, [string]$Content, [bool]$RestrictAcl = $false) {
  $TmpPath = "$Path.tmp.$PID." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8)
  $Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
  try {
    [System.IO.File]::WriteAllText($TmpPath, '', $Utf8NoBom)
    if ($RestrictAcl) {
      Set-RestrictedOwnerAcl -Path $TmpPath -IsDirectory $false -DeleteOnFailure $true
    }
    [System.IO.File]::WriteAllText($TmpPath, $Content, $Utf8NoBom)
    if (Test-Path $Path) {
      if ($RestrictAcl) {
        Set-RestrictedOwnerAcl -Path $Path -IsDirectory $false -DeleteOnFailure $false
      }
      [System.IO.File]::Replace($TmpPath, $Path, [NullString]::Value, $true)
    } else {
      [System.IO.File]::Move($TmpPath, $Path)
    }
  } catch {
    Remove-Item -Force -ErrorAction SilentlyContinue $TmpPath
    throw
  }
}

function Read-ValidatedHeadlessConfig([string]$Path) {
  if (-not (Test-Path $Path)) { return $null }
  try {
    $Cfg = Get-Content -Raw -Path $Path | ConvertFrom-Json
  } catch {
    return $null
  }
  if ($null -eq $Cfg) { return $null }
  $HubUrlVal = if ($Cfg.hubUrl) { ([string]$Cfg.hubUrl).Trim() } else { '' }
  $TokenVal = if ($Cfg.token) { ([string]$Cfg.token).Trim() } else { '' }
  $DataRelVal = if ($Cfg.dataRel) { ([string]$Cfg.dataRel).Trim() } else { '' }
  $UserIdVal = if ($Cfg.userId) { ([string]$Cfg.userId).Trim() } else { '' }
  if ($HubUrlVal -notmatch '^https?://') { return $null }
  if ($TokenVal -notmatch '^[A-Za-z0-9._~+/-]+=*$') { return $null }
  if (-not (Test-ValidDataRel $DataRelVal)) { return $null }
  if ($DataRelVal -match '^data/owners/([0-9a-f]{32})$') {
    if (-not $UserIdVal) { return $null }
    if ((Get-OwnerDataRel $UserIdVal) -ne $DataRelVal) { return $null }
  }
  return @{
    hubUrl = $HubUrlVal
    token = $TokenVal
    userId = $UserIdVal
    dataRel = $DataRelVal
  }
}

function Write-AtomicHeadlessConfig([string]$Path, [string]$HubUrlVal, [string]$TokenVal, [string]$UserIdVal, [string]$DataRelVal) {
  if ($HubUrlVal -notmatch '^https?://' -or $TokenVal -notmatch '^[A-Za-z0-9._~+/-]+=*$' -or -not (Test-ValidDataRel $DataRelVal)) {
    Fail 'Refusing to write invalid Club headless configuration.'
  }
  if ($DataRelVal -match '^data/owners/([0-9a-f]{32})$' -and ((-not $UserIdVal) -or ((Get-OwnerDataRel $UserIdVal) -ne $DataRelVal))) {
    Fail 'Refusing to write mismatched owner/data directory configuration.'
  }
  $Payload = @{
    version = 1
    hubUrl = $HubUrlVal
    token = $TokenVal
    userId = if ($UserIdVal) { $UserIdVal } else { $null }
    dataRel = $DataRelVal
  } | ConvertTo-Json -Depth 4
  Write-AtomicFile -Path $Path -Content ($Payload + "\`n") -RestrictAcl $true
}

function Test-ValidDataRel([string]$Rel) {
  return ($Rel -eq 'data') -or ($Rel -match '^data/owners/[0-9a-f]{32}$')
}

function Get-OwnerDataRel([string]$UserId) {
  $Sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $Bytes = [System.Text.Encoding]::UTF8.GetBytes($UserId)
    $Hex = ([System.BitConverter]::ToString($Sha.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant()).Substring(0, 32)
    return "data/owners/$Hex"
  } finally {
    $Sha.Dispose()
  }
}

function Resolve-DataDirFromRel([string]$RootDir, [string]$Rel) {
  $Normalized = $Rel.Replace('/', '\\')
  return Join-Path $RootDir $Normalized
}

function Format-Win32Arg([string]$Arg) {
  if ($null -eq $Arg -or $Arg -eq '') { return '""' }
  if ($Arg -notmatch '[\\s"]') { return $Arg }
  $Escaped = [regex]::Replace($Arg, '(\\\\*)"', '$1$1\\"')
  $Escaped = [regex]::Replace($Escaped, '(\\\\+)$', '$1$1')
  return '"' + $Escaped + '"'
}

function Format-ClubServerArgumentString([string]$BinPath, [string]$DataDir) {
  $ArgsList = @($BinPath, 'serve', '--quiet', '--host', '127.0.0.1', '--base-dir', $DataDir)
  $Supervisor = Join-Path $InstallDir 'club-supervisor.mjs'
  if ((Test-Path $Supervisor) -and ((Test-Path (Join-Path $InstallDir 'runtime/dist/club-build.json')) -or (Test-Path (Join-Path $InstallDir '.auto-switch')))) { $ArgsList = @($Supervisor) + $ArgsList }
  return (($ArgsList | ForEach-Object { Format-Win32Arg $_ }) -join ' ')
}

function Read-LogShared([string]$Path) {
  if (-not (Test-Path $Path)) { return '' }
  try {
    $Stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $Reader = [System.IO.StreamReader]::new($Stream, [System.Text.Encoding]::UTF8, $true)
      try {
        return $Reader.ReadToEnd()
      } finally {
        $Reader.Dispose()
      }
    } finally {
      $Stream.Dispose()
    }
  } catch {
    return ''
  }
}

function Fail([string]$Message) {
  Write-Error "[club] $Message"
  exit 1
}

function Info([string]$Message) {
  Write-Host "[club] $Message"
}

function Remove-RecordedTokenIfExited([string]$RecordPath, [string]$TokensDir, [int]$StoppedPid = 0) {
  if (-not (Test-Path $RecordPath)) { return }
  $Raw = (Get-Content -Raw -Path $RecordPath -ErrorAction SilentlyContinue)
  if (-not $Raw) {
    Remove-Item -Force -ErrorAction SilentlyContinue $RecordPath
    return
  }
  $Trimmed = $Raw.Trim()
  $Parts = $Trimmed -split '\\|', 2
  $RecPid = 0
  $RecTok = ''
  if ($Parts.Length -eq 2 -and $Parts[0] -match '^\\d+$') {
    $RecPid = [int]$Parts[0]
    $RecTok = $Parts[1].Trim()
  } else {
    $RecTok = $Trimmed
  }
  $CanRemove = $false
  if ($RecPid -gt 0) {
    if (($StoppedPid -gt 0 -and $RecPid -eq $StoppedPid) -or (-not (Get-Process -Id $RecPid -ErrorAction SilentlyContinue))) {
      $CanRemove = $true
    }
  } elseif ($StoppedPid -gt 0) {
    $CanRemove = $true
  }
  if ($CanRemove) {
    if ($RecTok -and $RecTok.StartsWith($TokensDir, [System.StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -Force -ErrorAction SilentlyContinue $RecTok
    }
    Remove-Item -Force -ErrorAction SilentlyContinue $RecordPath
  }
}

function Remove-OwnTokenFile([string]$TokenPath, [string]$RecordPath) {
  Remove-Item -Force -ErrorAction SilentlyContinue $TokenPath
  if (Test-Path $RecordPath) {
    $Current = (Get-Content -Raw -Path $RecordPath -ErrorAction SilentlyContinue)
    if ($Current -and $Current.Trim().EndsWith($TokenPath, [System.StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -Force -ErrorAction SilentlyContinue $RecordPath
    }
  }
}

function Stop-ClubServerIfOwned([string]$PidPath, [string]$ExpectedInstallDir) {
  if (-not (Test-Path $PidPath)) { return 0 }
  $PidText = (Get-Content -Raw -Path $PidPath).Trim()
  if ($PidText -notmatch '^\\d+$' -or [int]$PidText -le 0) { return 0 }
  $PidInt = [int]$PidText
  $Proc = Get-Process -Id $PidInt -ErrorAction SilentlyContinue
  if (-not $Proc) { return $PidInt }
  $ExpectedBin = Join-Path $ExpectedInstallDir 'runtime\\dist\\bin.mjs'
  $Owned = $false
  try {
    $Cim = Get-CimInstance Win32_Process -Filter "ProcessId=$PidInt" -ErrorAction SilentlyContinue
    if ($Cim -and $Cim.CommandLine -and $Cim.CommandLine.IndexOf($ExpectedBin, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $Owned = $true
    }
  } catch {}
  if (-not $Owned) { return 0 }
  Stop-Process -Id $PidInt -ErrorAction SilentlyContinue
  Wait-Process -Id $PidInt -Timeout 5 -ErrorAction SilentlyContinue
  if (-not $Proc.HasExited) { Fail 'Previous process is still stopping. Retry later.' }
  return $PidInt
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Fail 'Node.js 22.16+ is required. Install Node.js LTS from https://nodejs.org and re-run this command.'
}
$NodeExe = $NodeCmd.Source
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Fail 'npm is required alongside Node.js.'
}
if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
  Fail 'tar is required to unpack the Club headless runtime.'
}

& $NodeExe -e "${nodePreflight}" *> $null
if ($LASTEXITCODE -ne 0) {
  $NodeVer = (& $NodeExe -v)
  Fail "Node.js 22.16+ (with built-in node:sqlite) is required; found $NodeVer. Upgrade Node.js and re-run this command."
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$PrevUserId = ''
$PrevDataRel = ''
$ExistingCfg = Read-ValidatedHeadlessConfig $ConfigFile
if ($null -ne $ExistingCfg) {
  $PrevUserId = [string]$ExistingCfg.userId
  $PrevDataRel = [string]$ExistingCfg.dataRel
} else {
  if (Test-Path $LegacyDataDirFile) {
    $CandDataRel = (Get-Content -Raw -Path $LegacyDataDirFile -ErrorAction SilentlyContinue)
    if ($CandDataRel) {
      $CandDataRel = $CandDataRel.Trim()
      if (Test-ValidDataRel $CandDataRel) { $PrevDataRel = $CandDataRel }
    }
  }
  if (Test-Path $LegacyUserIdFile) {
    $PrevUserId = (Get-Content -Raw -Path $LegacyUserIdFile -ErrorAction SilentlyContinue).Trim()
  }
}
$LegacyUserDataDir = Join-Path (Join-Path $InstallDir 'data') 'userdata'

$HubToken = $null
$ActiveUserId = ''
$DataRel = 'data'
if ($EnrollCode) {
  Info 'Authorizing this machine with Club Hub...'
  $EnrollUserId = ''
  try {
    $Body = @{ code = $EnrollCode } | ConvertTo-Json -Compress
    $Response = Invoke-RestMethod -Method Post -Uri "$HubUrl/api/hub/computers/enroll" -ContentType 'application/json' -Body $Body
    if (-not $Response.token -or ([string]$Response.token) -notmatch '^[A-Za-z0-9._~+/-]+=*$') {
      Fail 'Club Hub returned an invalid enrollment token.'
    }
    $HubToken = [string]$Response.token
    if ($Response.userId) { $EnrollUserId = ([string]$Response.userId).Trim() }
    if (-not $EnrollUserId) {
      Fail 'Club Hub returned an enrollment response without a valid userId.'
    }
  } catch {
    Fail "Machine enrollment failed: $($_.Exception.Message). Generate a new command in Club -> Add machine and try again."
  }
  $OwnerDataRel = Get-OwnerDataRel $EnrollUserId
  if ($PrevUserId -and $PrevUserId -eq $EnrollUserId) {
    if ($PrevDataRel) {
      $DataRel = $PrevDataRel
    } elseif ((Test-Path $LegacyUserDataDir) -and -not (Test-Path (Resolve-DataDirFromRel $InstallDir $OwnerDataRel))) {
      $DataRel = 'data'
    } else {
      $DataRel = $OwnerDataRel
    }
  } else {
    $DataRel = $OwnerDataRel
    if ($PrevUserId -or (Test-Path $LegacyUserDataDir)) {
      Info 'Switching to an isolated data directory for this Club account (existing account data is preserved separately)...'
    }
  }
  $ActiveUserId = $EnrollUserId
  $DataDir = Resolve-DataDirFromRel $InstallDir $DataRel
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  Write-AtomicHeadlessConfig -Path $ConfigFile -HubUrlVal $HubUrl -TokenVal $HubToken -UserIdVal $ActiveUserId -DataRelVal $DataRel
} elseif (Test-Path $ConfigFile) {
  Info "Reusing existing Club machine configuration in $ConfigFile..."
  if ($null -eq $ExistingCfg) {
    Fail "Stored configuration in $ConfigFile is incomplete or corrupted. Generate a fresh command in Club -> Add machine."
  }
  $HubToken = [string]$ExistingCfg.token
  $ActiveUserId = [string]$ExistingCfg.userId
  $DataRel = [string]$ExistingCfg.dataRel
  $DataDir = Resolve-DataDirFromRel $InstallDir $DataRel
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  Write-AtomicHeadlessConfig -Path $ConfigFile -HubUrlVal $HubUrl -TokenVal $HubToken -UserIdVal $ActiveUserId -DataRelVal $DataRel
} elseif (Test-Path $LegacyTokenFile) {
  Info "Migrating legacy Club machine credentials to $ConfigFile..."
  $HubToken = (Get-Content -Raw -Path $LegacyTokenFile).Trim()
  if ($HubToken -notmatch '^[A-Za-z0-9._~+/-]+=*$') {
    Fail "Stored token in $LegacyTokenFile is malformed. Generate a fresh command in Club -> Add machine."
  }
  $ActiveUserId = $PrevUserId
  if ($PrevDataRel) {
    $DataRel = $PrevDataRel
  } elseif ($PrevUserId) {
    $OwnerDataRel = Get-OwnerDataRel $PrevUserId
    if (Test-Path (Resolve-DataDirFromRel $InstallDir $OwnerDataRel)) {
      $DataRel = $OwnerDataRel
    } else {
      $DataRel = 'data'
    }
  } else {
    $DataRel = 'data'
  }
  $DataDir = Resolve-DataDirFromRel $InstallDir $DataRel
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  Write-AtomicHeadlessConfig -Path $ConfigFile -HubUrlVal $HubUrl -TokenVal $HubToken -UserIdVal $ActiveUserId -DataRelVal $DataRel
} else {
  Fail 'CLUB_ENROLL_CODE is missing. Copy a fresh command from Club -> Add machine.'
}

Info 'Downloading Club headless runtime...'
$ArchiveTmp = Join-Path $InstallDir 'runtime.tar.gz.tmp'
$StageDir = Join-Path $InstallDir 'runtime.next'
if (Test-Path $ArchiveTmp) { Remove-Item -Force $ArchiveTmp }
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

$DownloadResponse = Invoke-WebRequest -Uri "$HubUrl/api/hub/computers/runtime.tar.gz" -Headers @{ Authorization = "Bearer $HubToken" } -OutFile $ArchiveTmp -PassThru
$ExpectedSha = $null
if ($DownloadResponse.Headers -and $DownloadResponse.Headers['x-club-runtime-sha256']) {
  $HeaderVal = $DownloadResponse.Headers['x-club-runtime-sha256']
  $ExpectedSha = if ($HeaderVal -is [array]) { [string]$HeaderVal[0] } else { [string]$HeaderVal }
  $ExpectedSha = $ExpectedSha.Trim().ToLowerInvariant()
}
if (-not $ExpectedSha -or $ExpectedSha -notmatch '^[0-9a-f]{64}$') { Fail 'Missing runtime checksum.' }
if ($ExpectedSha -and $ExpectedSha -match '^[0-9a-f]{64}$') {
  $ActualSha = (Get-FileHash -Path $ArchiveTmp -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    Remove-Item -Force -ErrorAction SilentlyContinue $ArchiveTmp
    Fail "Downloaded runtime archive failed integrity verification (expected $ExpectedSha, got $ActualSha)."
  }
}

& tar -xzf $ArchiveTmp -C $StageDir
if ($LASTEXITCODE -ne 0) { Fail 'Failed to extract Club headless runtime archive.' }
[System.IO.File]::WriteAllText((Join-Path $StageDir '.archive-sha256'), $ActualSha)
Remove-Item -Force $ArchiveTmp

Info 'Installing runtime dependencies...'
Push-Location $StageDir
try {
  & npm install --omit=dev --ignore-scripts --engine-strict=false --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) {
    Fail "npm install failed. Your machine credentials are already saved; retry with: irm '$HubUrl/api/hub/computers/install.ps1' | iex"
  }
  $OverlayScript = Join-Path $StageDir 'apply-overlays.mjs'
  if (Test-Path $OverlayScript) {
    & $NodeExe $OverlayScript
    if ($LASTEXITCODE -ne 0) { Fail 'Failed to apply runtime overlays.' }
  }
} finally {
  Pop-Location
}

$StoppedPid = Stop-ClubServerIfOwned -PidPath $PidFile -ExpectedInstallDir $InstallDir
Remove-RecordedTokenIfExited -RecordPath $TokenRecordFile -TokensDir $RuntimeTokensDir -StoppedPid $StoppedPid

$AutoSwitch = Join-Path $InstallDir '.auto-switch'
$AutoPrevious = Join-Path $InstallDir 'runtime.auto-prev'
$DbBackup = Join-Path $InstallDir '.db-backup'
if ((Test-Path $AutoSwitch) -and (Test-Path $DbBackup)) {
  & $NodeExe (Join-Path $InstallDir 'club-supervisor.mjs') (Join-Path $RuntimeDir 'dist/bin.mjs') --restore-only
  if ($LASTEXITCODE -ne 0) { Fail "Could not recover the previous database." }
}
if (Test-Path $DbBackup) { Remove-Item -Recurse -Force $DbBackup }
if ((Test-Path $AutoSwitch) -and (Test-Path (Join-Path $AutoPrevious 'dist/bin.mjs') -PathType Leaf)) {
  if (Test-Path $RuntimeDir) { Remove-Item -Recurse -Force $RuntimeDir }
  Move-Item -Path $AutoPrevious -Destination $RuntimeDir
}
if (Test-Path $AutoSwitch) { Remove-Item -Force $AutoSwitch }
$OldRuntime = Join-Path $InstallDir 'runtime.prev'
if (Test-Path $RuntimeDir) {
  if ((Test-Path (Join-Path $RuntimeDir $ConfirmedMarker)) -or (-not (Test-Path $OldRuntime))) {
    if (Test-Path $OldRuntime) { Remove-Item -Recurse -Force $OldRuntime }
    Move-Item -Path $RuntimeDir -Destination $OldRuntime
  } else {
    Remove-Item -Recurse -Force $RuntimeDir
  }
}
Move-Item -Path $StageDir -Destination $RuntimeDir
$Rejected = Join-Path $InstallDir '.auto-rejected'
if (Test-Path $Rejected) { Remove-Item -Force $Rejected }
if (Test-Path $AutoPrevious) { Remove-Item -Recurse -Force $AutoPrevious }
if (Test-Path (Join-Path $RuntimeDir 'dist\\club-supervisor.mjs')) {
  Copy-Item -Force (Join-Path $RuntimeDir 'dist\\club-supervisor.mjs') (Join-Path $InstallDir 'club-supervisor.mjs')
}

$StartScript = Join-Path $InstallDir 'start.ps1'
$SafeNodeExe = $NodeExe.Replace("'", "''")
(@'
$ErrorActionPreference = 'Stop'
$InstallDir = $PSScriptRoot
${windowsRuntimePaths}
${windowsRuntimeToken}
$env:CLUB_HUB_URL = $HubUrlVal
$env:CLUB_HUB_TOKEN_FILE = $RuntimeTokenFile
$BinPath = Join-Path $InstallDir 'runtime\\dist\\bin.mjs'
$DataDir = Join-Path $InstallDir ($DataRel.Replace('/', '\\'))
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
try {
  $Supervisor = Join-Path $InstallDir 'club-supervisor.mjs'
  if ((Test-Path $Supervisor) -and ((Test-Path (Join-Path $InstallDir 'runtime/dist/club-build.json')) -or (Test-Path (Join-Path $InstallDir '.auto-switch')))) {
    & $NodeExe $Supervisor $BinPath serve --quiet --host 127.0.0.1 --base-dir $DataDir
  } else { & $NodeExe $BinPath serve --quiet --host 127.0.0.1 --base-dir $DataDir }
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $RuntimeTokenFile
}
'@).Replace('__CLUB_NODE_EXE__', $SafeNodeExe) | Set-Content -Path $StartScript -Encoding UTF8

$StopScript = Join-Path $InstallDir 'stop.ps1'
@'
$InstallDir = $PSScriptRoot
$PidFile = Join-Path $InstallDir 'server.pid'
$TokenRecordFile = Join-Path $InstallDir 'server.token-file'
$RuntimeTokensDir = Join-Path $InstallDir '.runtime-tokens'
$StoppedPid = 0
if (Test-Path $PidFile) {
  $PidText = (Get-Content -Raw -Path $PidFile).Trim()
  if ($PidText -match '^\\d+$' -and [int]$PidText -gt 0) {
    $PidInt = [int]$PidText
    $ProcObj = Get-Process -Id $PidInt -ErrorAction SilentlyContinue
    if (-not $ProcObj) {
      $StoppedPid = $PidInt
    } else {
      $ExpectedBin = Join-Path $InstallDir 'runtime\\dist\\bin.mjs'
      $Owned = $false
      try {
        $Cim = Get-CimInstance Win32_Process -Filter "ProcessId=$PidInt" -ErrorAction SilentlyContinue
        if ($Cim -and $Cim.CommandLine -and $Cim.CommandLine.IndexOf($ExpectedBin, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $Owned = $true
        }
      } catch {}
      if ($Owned) {
        Stop-Process -Id $PidInt -ErrorAction SilentlyContinue
        Wait-Process -Id $PidInt -Timeout 5 -ErrorAction SilentlyContinue
        $StoppedPid = $PidInt
        Write-Host "[club] Stopped PID $PidText."
      } else {
        Write-Host "[club] Skipping PID $PidText (process does not match this Club installation)."
      }
    }
  }
  Remove-Item -Force -ErrorAction SilentlyContinue $PidFile
} else {
  Write-Host '[club] Not running.'
}
if (Test-Path $TokenRecordFile) {
  $RecordedRaw = (Get-Content -Raw -Path $TokenRecordFile -ErrorAction SilentlyContinue)
  if ($RecordedRaw) {
    $Trimmed = $RecordedRaw.Trim()
    $Parts = $Trimmed -split '\\|', 2
    $RecPid = 0
    $RecTok = ''
    if ($Parts.Length -eq 2 -and $Parts[0] -match '^\\d+$') {
      $RecPid = [int]$Parts[0]
      $RecTok = $Parts[1].Trim()
    } else {
      $RecTok = $Trimmed
    }
    $CanRemove = $false
    if ($RecPid -gt 0) {
      if (($StoppedPid -gt 0 -and $RecPid -eq $StoppedPid) -or (-not (Get-Process -Id $RecPid -ErrorAction SilentlyContinue))) {
        $CanRemove = $true
      }
    } elseif ($StoppedPid -gt 0) {
      $CanRemove = $true
    }
    if ($CanRemove) {
      if ($RecTok -and $RecTok.StartsWith($RuntimeTokensDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -Force -ErrorAction SilentlyContinue $RecTok
      }
      Remove-Item -Force -ErrorAction SilentlyContinue $TokenRecordFile
    }
  } else {
    Remove-Item -Force -ErrorAction SilentlyContinue $TokenRecordFile
  }
}
'@ | Set-Content -Path $StopScript -Encoding UTF8

$RestartScript = Join-Path $InstallDir 'restart.ps1'
(@'
$ErrorActionPreference = 'Stop'
$InstallDir = $PSScriptRoot
& (Join-Path $InstallDir 'stop.ps1') *> $null
function Format-Win32Arg([string]$Arg) {
  if ($null -eq $Arg -or $Arg -eq '') { return '""' }
  if ($Arg -notmatch '[\\s"]') { return $Arg }
  $Escaped = [regex]::Replace($Arg, '(\\\\*)"', '$1$1\\"')
  $Escaped = [regex]::Replace($Escaped, '(\\\\+)$', '$1$1')
  return '"' + $Escaped + '"'
}
function Format-ClubServerArgumentString([string]$BinPath, [string]$DataDir) {
  $ArgsList = @($BinPath, 'serve', '--quiet', '--host', '127.0.0.1', '--base-dir', $DataDir)
  $Supervisor = Join-Path $InstallDir 'club-supervisor.mjs'
  if ((Test-Path $Supervisor) -and ((Test-Path (Join-Path $InstallDir 'runtime/dist/club-build.json')) -or (Test-Path (Join-Path $InstallDir '.auto-switch')))) { $ArgsList = @($Supervisor) + $ArgsList }
  return (($ArgsList | ForEach-Object { Format-Win32Arg $_ }) -join ' ')
}
function Read-LogShared([string]$Path) {
  if (-not (Test-Path $Path)) { return '' }
  try {
    $Stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $Reader = [System.IO.StreamReader]::new($Stream, [System.Text.Encoding]::UTF8, $true)
      try { return $Reader.ReadToEnd() } finally { $Reader.Dispose() }
    } finally { $Stream.Dispose() }
  } catch { return '' }
}
${windowsRuntimePaths}
$TokenRecordFile = Join-Path $InstallDir 'server.token-file'
${windowsRuntimeToken}
$BinPath = Join-Path $InstallDir 'runtime\\dist\\bin.mjs'
$DataDir = Join-Path $InstallDir ($DataRel.Replace('/', '\\'))
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$LogFile = Join-Path $InstallDir 'server.log'
$ErrLogFile = Join-Path $InstallDir 'server.err.log'
$PidFile = Join-Path $InstallDir 'server.pid'
if (Test-Path $LogFile) { Move-Item -Force -Path $LogFile -Destination "$LogFile.prev" -ErrorAction SilentlyContinue }
if (Test-Path $ErrLogFile) { Move-Item -Force -Path $ErrLogFile -Destination "$ErrLogFile.prev" -ErrorAction SilentlyContinue }
$env:CLUB_HUB_URL = $HubUrlVal
$env:CLUB_HUB_TOKEN_FILE = $RuntimeTokenFile
$ServerArgs = Format-ClubServerArgumentString -BinPath $BinPath -DataDir $DataDir
try {
  $Proc = Start-Process -FilePath $NodeExe -ArgumentList $ServerArgs -WindowStyle Hidden -RedirectStandardOutput $LogFile -RedirectStandardError $ErrLogFile -PassThru
} catch {
  Remove-Item -Force -ErrorAction SilentlyContinue $RuntimeTokenFile
  throw
}
[System.IO.File]::WriteAllText($PidFile, [string]$Proc.Id, $Utf8NoBom)
[System.IO.File]::WriteAllText($TokenRecordFile, "$($Proc.Id)|$RuntimeTokenFile", $Utf8NoBom)
$TokenConsumed = $false
for ($i = 0; $i -lt 6; $i++) {
  Start-Sleep -Seconds 1
  if ($Proc.HasExited) {
    Remove-Item -Force -ErrorAction SilentlyContinue $RuntimeTokenFile
    $CurRec = (Get-Content -Raw -Path $TokenRecordFile -ErrorAction SilentlyContinue)
    if ($CurRec -and $CurRec.Trim().EndsWith($RuntimeTokenFile, [System.StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -Force -ErrorAction SilentlyContinue $TokenRecordFile
    }
    Write-Error "[club] Server exited unexpectedly. Check $LogFile and $ErrLogFile."
    exit 1
  }
  $CombinedLogs = (Read-LogShared -Path $LogFile) + (Read-LogShared -Path $ErrLogFile)
  if ($CombinedLogs -match 'Club Hub 节点已连接|Hub 拒绝 Node 请求|Club Hub 连接已结束') {
    $TokenConsumed = $true
    break
  }
}
if ($TokenConsumed) {
  Remove-Item -Force -ErrorAction SilentlyContinue $RuntimeTokenFile
  $CurRec = (Get-Content -Raw -Path $TokenRecordFile -ErrorAction SilentlyContinue)
  if ($CurRec -and $CurRec.Trim().EndsWith($RuntimeTokenFile, [System.StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -Force -ErrorAction SilentlyContinue $TokenRecordFile
  }
}
Write-Host "[club] Running (PID $($Proc.Id))."
'@).Replace('__CLUB_NODE_EXE__', $SafeNodeExe) | Set-Content -Path $RestartScript -Encoding UTF8

if (Test-Path $LogFile) { Move-Item -Force -Path $LogFile -Destination "$LogFile.prev" -ErrorAction SilentlyContinue }
if (Test-Path $ErrLogFile) { Move-Item -Force -Path $ErrLogFile -Destination "$ErrLogFile.prev" -ErrorAction SilentlyContinue }

$LaunchCfg = Read-ValidatedHeadlessConfig $ConfigFile
if ($null -eq $LaunchCfg) { Fail "Stored configuration in $ConfigFile is incomplete or invalid." }
New-Item -ItemType Directory -Force -Path $RuntimeTokensDir | Out-Null
Set-RestrictedOwnerAcl -Path $RuntimeTokensDir -IsDirectory $true
$LaunchTokenFile = Join-Path $RuntimeTokensDir ("token." + $PID + "." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
Write-AtomicFile -Path $LaunchTokenFile -Content ([string]$LaunchCfg.token) -RestrictAcl $true
$LaunchDataDir = Resolve-DataDirFromRel $InstallDir ([string]$LaunchCfg.dataRel)
New-Item -ItemType Directory -Force -Path $LaunchDataDir | Out-Null

Info 'Starting Club headless server in background...'
$BinPath = Join-Path $RuntimeDir 'dist\\bin.mjs'
$ServerArgs = Format-ClubServerArgumentString -BinPath $BinPath -DataDir $LaunchDataDir
$PrevHubUrl = $env:CLUB_HUB_URL
$PrevTokenFile = $env:CLUB_HUB_TOKEN_FILE
try {
  $env:CLUB_HUB_URL = [string]$LaunchCfg.hubUrl
  $env:CLUB_HUB_TOKEN_FILE = $LaunchTokenFile
  $Proc = Start-Process -FilePath $NodeExe -ArgumentList $ServerArgs -WindowStyle Hidden -RedirectStandardOutput $LogFile -RedirectStandardError $ErrLogFile -PassThru
} catch {
  Remove-OwnTokenFile -TokenPath $LaunchTokenFile -RecordPath $TokenRecordFile
  throw
} finally {
  $env:CLUB_HUB_URL = $PrevHubUrl
  $env:CLUB_HUB_TOKEN_FILE = $PrevTokenFile
}
[System.IO.File]::WriteAllText($PidFile, [string]$Proc.Id, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText($TokenRecordFile, "$($Proc.Id)|$LaunchTokenFile", [System.Text.UTF8Encoding]::new($false))

$Connected = $false
$Rejected = $false
$TokenConsumed = $false
for ($i = 0; $i -lt $ConnectWaitSeconds; $i++) {
  Start-Sleep -Seconds 1
  if ($Proc.HasExited) {
    Remove-OwnTokenFile -TokenPath $LaunchTokenFile -RecordPath $TokenRecordFile
    if (Test-Path $OldRuntime) {
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $RuntimeDir
      Move-Item -Path $OldRuntime -Destination $RuntimeDir
    }
    Fail "Club headless server exited unexpectedly. Check $LogFile and $ErrLogFile."
  }
  $CombinedLogs = (Read-LogShared -Path $LogFile) + (Read-LogShared -Path $ErrLogFile)
  if (-not $TokenConsumed -and $CombinedLogs -match 'Club Hub 节点已连接|Hub 拒绝 Node 请求|Club Hub 连接已结束') {
    $TokenConsumed = $true
    Remove-OwnTokenFile -TokenPath $LaunchTokenFile -RecordPath $TokenRecordFile
  }
  if ($CombinedLogs -match 'Hub 拒绝 Node 请求') { $Rejected = $true; break }
  if ($CombinedLogs -match 'Club Hub 节点已连接') { $Connected = $true; break }
}

if ($Rejected) {
  & $StopScript *> $null
  Remove-OwnTokenFile -TokenPath $LaunchTokenFile -RecordPath $TokenRecordFile
  if (Test-Path $OldRuntime) {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $RuntimeDir
    Move-Item -Path $OldRuntime -Destination $RuntimeDir
  }
  Fail "Club Hub rejected this machine registration. Check $LogFile and $ErrLogFile."
}

if ($Connected) {
  Remove-OwnTokenFile -TokenPath $LaunchTokenFile -RecordPath $TokenRecordFile
  [System.IO.File]::WriteAllText((Join-Path $RuntimeDir $ConfirmedMarker), "confirmed\`n", [System.Text.UTF8Encoding]::new($false))
  if (Test-Path $OldRuntime) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $OldRuntime }
  Remove-Item -Force -ErrorAction SilentlyContinue $LegacyTokenFile, $LegacyHubUrlFile, $LegacyUserIdFile, $LegacyDataDirFile, (Join-Path $InstallDir '.runtime-token')
  Info "Connected! This machine is now running (PID $($Proc.Id)) and will appear automatically under your Club account."
} else {
  Info "Running (PID $($Proc.Id)). Connecting to Club Hub in the background. Check logs if it does not appear within a few seconds."
  if (Test-Path $OldRuntime) {
    Info "Previous confirmed runtime kept at $OldRuntime until Hub registration is confirmed."
  }
}
Info "Logs:    $LogFile"
Info "Stop:    $StopScript"
Info "Restart: $RestartScript"
`;
}
