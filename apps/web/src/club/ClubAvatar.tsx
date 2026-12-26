import {
  clubAvatarColor,
  clubAvatarInitial,
  normalizeBuiltinClubAvatarPath,
} from "@t3tools/client-runtime/club-avatar";
import { clubGroupAvatarLayout } from "@t3tools/client-runtime/club-group-avatar";
import { UserRoundIcon, UsersIcon } from "lucide-react";
import type { CSSProperties } from "react";

import { cn } from "../lib/utils";

/** 为子路径托管补齐内置 `/avatars/v1/...`（及 `/api/hub/avatars/v1/...`）的 BASE_URL 前缀。 */
export function resolveWebAvatarUrl(url: string | null | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  const builtin = normalizeBuiltinClubAvatarPath(trimmed);
  if (!builtin) return trimmed;
  // Built-in portrait SVGs average ~158 KB each while the generated 128x128 PNGs average ~25 KB.
  const optimized = builtin.replace(/^(\/avatars\/v1\/portrait\/[^/]+)\.svg$/i, "$1.png");
  const base = (import.meta.env.BASE_URL ?? "/").replace(/\/+$/, "");
  return base ? `${base}${optimized}` : optimized;
}

const SHAPE_CLASS = {
  circle: "rounded-full",
  rounded: "rounded-lg",
  square: "rounded-none",
} as const;

export function ClubAvatar(props: {
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly avatarId?: string | null | undefined;
  readonly size?: number | undefined;
  readonly fontSize?: number | undefined;
  readonly shape?: keyof typeof SHAPE_CLASS | undefined;
  readonly className?: string | undefined;
}) {
  const initial = clubAvatarInitial(props.name);
  const seed = props.avatarId?.trim() || props.name?.trim() || "";
  const resolvedSrc = resolveWebAvatarUrl(props.avatarUrl);
  const fontSize =
    props.fontSize ??
    (props.size !== undefined ? Math.max(10, Math.round(props.size * 0.44)) : undefined);
  const style: Record<string, string | number> = {
    ...(props.size !== undefined ? { width: props.size, height: props.size } : {}),
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(initial
      ? {
          "--club-avatar-bg": clubAvatarColor(seed, false),
          "--club-avatar-bg-dark": clubAvatarColor(seed, true),
        }
      : {}),
  };
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden font-medium leading-none",
        SHAPE_CLASS[props.shape ?? "circle"],
        initial ? "club-avatar-tinted" : "bg-muted text-muted-foreground",
        props.className,
      )}
      style={Object.keys(style).length > 0 ? (style as CSSProperties) : undefined}
    >
      {initial || <UserRoundIcon className="size-1/2 text-muted-foreground" aria-hidden="true" />}
      {resolvedSrc ? (
        <img
          key={resolvedSrc}
          src={resolvedSrc}
          alt=""
          width={props.size}
          height={props.size}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 size-full bg-muted object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      ) : null}
    </span>
  );
}

export type ClubGroupAvatarMemberInput = {
  readonly id?: string | undefined;
  readonly actorKind?: string | undefined;
  readonly actorId?: string | undefined;
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly actor?: { readonly name?: string | null; readonly avatarUrl?: string | null } | null;
};

const mosaicMemberKey = (m: ClubGroupAvatarMemberInput) =>
  m.actorId !== undefined ? `${m.actorKind ?? ""}:${m.actorId}` : (m.id ?? "");

export function ClubGroupAvatar({
  members,
  size = 40,
  borderRadius,
  gap,
  className,
}: {
  readonly members: ReadonlyArray<ClubGroupAvatarMemberInput>;
  readonly size?: number | undefined;
  readonly borderRadius?: number | undefined;
  readonly gap?: number | undefined;
  readonly className?: string | undefined;
}) {
  const mosaic = clubGroupAvatarLayout(members, size, gap, borderRadius);
  const cellFontSize = Math.max(6, Math.round(mosaic.cell * 0.5));
  return (
    <span
      aria-hidden="true"
      className={cn("club-group-mosaic shrink-0", className)}
      style={{
        width: size,
        height: size,
        borderRadius: mosaic.borderRadius,
        gap: mosaic.gap,
      }}
    >
      {mosaic.rows.length > 0 ? (
        mosaic.rows.map((row) => (
          <span
            key={row.map(mosaicMemberKey).join(",")}
            className="flex justify-center"
            style={{ gap: mosaic.gap }}
          >
            {row.map((m) => (
              <ClubAvatar
                key={mosaicMemberKey(m)}
                avatarId={m.actorId ?? m.id}
                name={m.actor?.name ?? m.name ?? m.actorId ?? m.id}
                avatarUrl={m.actor?.avatarUrl ?? m.avatarUrl}
                size={mosaic.cell}
                fontSize={cellFontSize}
                shape="square"
              />
            ))}
          </span>
        ))
      ) : (
        <UsersIcon className="size-4 text-muted-foreground" aria-hidden="true" />
      )}
    </span>
  );
}
