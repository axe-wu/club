import { useSyncExternalStore } from "react";

export interface ClubDiagnosticLogEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly message: string;
}

const MAX_LOG_ENTRIES = 120;
const MAX_MESSAGE_CHARS = 600;

let nextEntryId = 1;
let entries: ClubDiagnosticLogEntry[] = [];
const listeners = new Set<() => void>();
let installed = false;

function emit() {
  for (const listener of listeners) listener();
}

function formatArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function redactSensitiveText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|code|credential|secret|auth)=)[^&\s]+/gi, "$1[REDACTED]");
}

export function appendClubDiagnosticLog(
  level: ClubDiagnosticLogEntry["level"],
  message: string,
): void {
  const cleaned = redactSensitiveText(message).trim();
  if (!cleaned) return;
  const truncated =
    cleaned.length > MAX_MESSAGE_CHARS ? `${cleaned.slice(0, MAX_MESSAGE_CHARS)}…` : cleaned;
  entries = [
    {
      id: nextEntryId++,
      timestamp: new Date().toISOString(),
      level,
      message: truncated,
    },
    ...entries,
  ].slice(0, MAX_LOG_ENTRIES);
  emit();
}

export function clearClubDiagnosticLogs(): void {
  if (entries.length === 0) return;
  entries = [];
  emit();
}

export function getClubDiagnosticLogs(): ReadonlyArray<ClubDiagnosticLogEntry> {
  return entries;
}

export function installClubDiagnosticsCapture(): void {
  if (installed) return;
  installed = true;
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.warn = (...args: unknown[]) => {
    appendClubDiagnosticLog("warn", args.map(formatArg).join(" "));
    origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    appendClubDiagnosticLog("error", args.map(formatArg).join(" "));
    origError(...args);
  };
  appendClubDiagnosticLog("info", "Club 移动端诊断日志采集已启动");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useClubDiagnosticLogs(): ReadonlyArray<ClubDiagnosticLogEntry> {
  return useSyncExternalStore(subscribe, getClubDiagnosticLogs, getClubDiagnosticLogs);
}
