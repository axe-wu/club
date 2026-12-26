// Club 头像基础工具唯一真源：8 色确定性色板（与 iOS FNV-1a 一致）、代理对安全首字与内置路径归一化。
const CLUB_AVATAR_LIGHT_COLORS = [
  "#F3BFBA",
  "#E8C8A4",
  "#D0D2A5",
  "#B3D9B9",
  "#A0DBD6",
  "#A8D5F0",
  "#C5CAF5",
  "#E5C0E1",
] as const;

const CLUB_AVATAR_DARK_COLORS = [
  "#734844",
  "#6B4F2F",
  "#575830",
  "#3C5F43",
  "#26605D",
  "#315B72",
  "#4F5276",
  "#684965",
] as const;

const avatarTextEncoder = new TextEncoder();

function clubAvatarPaletteIndex(id: string): number {
  let hash = 2_166_136_261;
  for (const byte of avatarTextEncoder.encode(id)) {
    hash = Math.imul(hash ^ byte, 16_777_619) >>> 0;
  }
  return hash % CLUB_AVATAR_LIGHT_COLORS.length;
}

export function clubAvatarColor(id: string, dark: boolean): string {
  return (dark ? CLUB_AVATAR_DARK_COLORS : CLUB_AVATAR_LIGHT_COLORS)[clubAvatarPaletteIndex(id)]!;
}

export function clubAvatarInitial(name: string | null | undefined, fallback = ""): string {
  const trimmed = name?.trim();
  const first = trimmed ? Array.from(trimmed)[0] : undefined;
  return first ? first.toUpperCase() : fallback;
}

export function normalizeBuiltinClubAvatarPath(avatar: string | null | undefined): string | null {
  const trimmed = avatar?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/avatars/v1/")) return trimmed;
  if (trimmed.startsWith("/api/hub/avatars/v1/")) return trimmed.slice("/api/hub".length);
  return null;
}
