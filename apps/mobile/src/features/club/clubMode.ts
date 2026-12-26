import type { ClubGroupCandidate } from "@t3tools/client-runtime/club-member-directory";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

export type { ClubGroupCandidate };

export function isClubMobileApp(): boolean {
  return true;
}

// `label` resolves on each read so the picker follows a language switch.
function avatarPack<const Id extends string>(
  id: Id,
  labelMessage: string,
  start: number,
  end: number,
) {
  return {
    id,
    labelMessage,
    get label() {
      return m(labelMessage);
    },
    start,
    end,
  } as const;
}

export const CLUB_AVATAR_PACKS = [
  avatarPack("gaze", msg("Geometric", { $context: "avatar style" }), 1, 48),
  avatarPack("moods", msg("Expressions", { $context: "avatar style" }), 1, 48),
  avatarPack("thumbs", msg("Minimal", { $context: "avatar style" }), 1, 48),
  avatarPack("clay", msg("Clay", { $context: "avatar style" }), 1, 48),
] as const;

export function clubAvatarPackUrls(packId: (typeof CLUB_AVATAR_PACKS)[number]["id"]): string[] {
  const pack = CLUB_AVATAR_PACKS.find((item) => item.id === packId);
  if (!pack) return [];
  const urls: string[] = [];
  for (let i = pack.start; i <= pack.end; i += 1) {
    urls.push(`/avatars/v1/${pack.id}/${pack.id}-${String(i).padStart(2, "0")}.svg`);
  }
  return urls;
}

const ALL_BUILTIN_AVATAR_URLS: ReadonlyArray<string> = CLUB_AVATAR_PACKS.flatMap((pack) =>
  clubAvatarPackUrls(pack.id),
);

export function defaultClubAgentAvatar(seed: string): string {
  let hash = 0;
  for (const char of seed) {
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return ALL_BUILTIN_AVATAR_URLS[hash % ALL_BUILTIN_AVATAR_URLS.length]!;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  let result = "";
  for (const char of value) {
    if (result.length + char.length > maxUnits) break;
    result += char;
  }
  return result.trim();
}

export function buildDefaultClubGroupName(
  members: readonly ClubGroupCandidate[],
  selfName: string,
): string {
  const memberNames = members.map((member) => member.name.trim()).filter(Boolean);
  if (memberNames.length === 0) return "";
  const allNames = [selfName.trim() || m(msg("Me")), ...memberNames];
  const names = allNames.slice(0, 3).join(m(msg(", ", { $context: "separator between names" })));
  const summary =
    allNames.length > 3
      ? m(
          msg("{names} and {more, plural, one {{more} other} other {{more} others}}", {
            names,
            more: allNames.length - 3,
            count: allNames.length,
          }),
        )
      : names;
  return truncateUtf16Safe(summary, 128);
}
