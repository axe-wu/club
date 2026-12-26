import type { ClubAgent } from "@t3tools/contracts";
import { UploadIcon } from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import manifest from "../../public/avatars/v1/manifest.json";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { m } from "../i18n/messages";
import { ClubAvatar, resolveWebAvatarUrl } from "./ClubAvatar";

const labels: Record<string, string> = {
  gaze: msg("Geometric", { $context: "avatar style" }),
  moods: msg("Expressions", { $context: "avatar style" }),
  thumbs: msg("Minimal", { $context: "avatar style" }),
  clay: msg("Clay", { $context: "avatar style" }),
};
const avatarPath = (pack: string, id: string) => `/avatars/v1/${pack}/${id}.svg`;

export function defaultClubAgentAvatar(seed: string): string {
  const urls = manifest.packs.flatMap((pack) => pack.ids.map((id) => avatarPath(pack.id, id)));
  let hash = 0;
  for (const char of seed) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return urls[hash % urls.length]!;
}

/** 兼容未改动的审批卡调用方；新代码直接使用 `<ClubAvatar>`。 */
export function ClubAgentAvatar({
  agent,
  size = 44,
}: {
  agent: Pick<ClubAgent, "name" | "avatarUrl">;
  size?: number;
}) {
  return <ClubAvatar name={agent.name} avatarUrl={agent.avatarUrl} size={size} />;
}

export function ClubAgentAvatarPicker({
  agent,
  onSave,
  onClose,
}: {
  agent: ClubAgent;
  onSave: (url: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const current = agent.avatarUrl ?? avatarPath(manifest.packs[0]!.id, manifest.packs[0]!.ids[0]!);
  const [packId, setPackId] = useState(
    manifest.packs.find((pack) => pack.ids.some((id) => avatarPath(pack.id, id) === current))?.id ??
      "gaze",
  );
  const gt = useGT();
  const resolve = useMessages();
  const packLabel = (id: string) => {
    const label = labels[id];
    return label === undefined ? undefined : resolve(label);
  };
  const [selected, setSelected] = useState(current);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pack = manifest.packs.find((candidate) => candidate.id === packId)!;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 将用户选择的图片和缩放同步到原生裁切画布。
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!image || !context) return;
    const side = Math.min(image.naturalWidth, image.naturalHeight) / zoom;
    context.clearRect(0, 0, 256, 256);
    context.drawImage(
      image,
      (image.naturalWidth - side) / 2,
      (image.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      256,
      256,
    );
  }, [image, zoom]);
  const upload = async (file: File) => {
    setError("");
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const loaded = new Image();
      loaded.src = url;
      await loaded.decode();
      setImage(loaded);
      setZoom(1);
    } catch {
      setError(m(msg("Couldn't read the image")));
    }
  };
  const save = async () => {
    setBusy(true);
    const url = image ? canvas.current!.toDataURL("image/webp", 0.9) : selected;
    if (await onSave(url)) onClose();
    setBusy(false);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Avatar</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col items-center gap-3">
            {image ? (
              <canvas
                ref={canvas}
                width={256}
                height={256}
                className="size-24 rounded-full"
                aria-label={gt("Crop preview")}
              />
            ) : (
              <img
                src={resolveWebAvatarUrl(selected)}
                alt={gt("Avatar preview")}
                className="size-24 rounded-full object-cover"
              />
            )}
            {image ? (
              <label className="flex w-full items-center gap-3 text-sm">
                <T>Zoom</T>
                <input
                  aria-label={gt("Avatar zoom")}
                  type="range"
                  min={1}
                  max={3}
                  step={0.05}
                  value={zoom}
                  onChange={(event) => setZoom(Number(event.currentTarget.value))}
                  className="flex-1"
                />
              </label>
            ) : null}
            <Button variant="outline" size="sm" onClick={() => input.current?.click()}>
              <UploadIcon className="size-4" />
              <T>Upload image</T>
            </Button>
            <input
              ref={input}
              type="file"
              accept="image/*"
              hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) void upload(file);
              }}
            />
          </div>
          <div className="mt-4">
            <ToggleGroup
              size="workspace"
              variant="workspace"
              value={[packId]}
              aria-label={gt("Avatar category")}
            >
              {manifest.packs.map((item) => (
                <Toggle key={item.id} value={item.id} onClick={() => setPackId(item.id)}>
                  {packLabel(item.id)}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          <div
            className="mt-3 grid max-h-64 grid-cols-6 gap-2 overflow-y-auto"
            aria-label={packLabel(packId)}
          >
            {pack.ids.map((id) => {
              const url = avatarPath(pack.id, id);
              return (
                <button
                  key={id}
                  type="button"
                  aria-label={id}
                  aria-pressed={!image && selected === url}
                  onClick={() => {
                    setSelected(url);
                    setImage(null);
                  }}
                  className="rounded-full p-1 hover:bg-accent aria-pressed:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <img
                    src={resolveWebAvatarUrl(url)}
                    alt=""
                    loading="lazy"
                    className="aspect-square w-full rounded-full"
                  />
                </button>
              );
            })}
          </div>
          {error ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy} onClick={() => void save()}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
