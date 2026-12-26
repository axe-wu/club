import type { PreviewAnnotationRect, ScopedThreadRef } from "@t3tools/contracts";
import {
  deliverableAnnotationMarksMessage,
  deliverableAnnotationStartMessage,
  deliverableAnnotationStopMessage,
  readDeliverableAnnotationTarget,
  type DeliverableAnnotationTarget,
} from "@t3tools/shared/deliverableAnnotation";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  MessageSquarePlusIcon,
  SendHorizontalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";

import { readComposerImageBytes } from "../components/chat/composerAttachmentFiles";
import { Button } from "../components/ui/button";
import { type ComposerImageAttachment, useComposerDraftStore } from "../composerDraftStore";
import { capturePreviewAnnotationScreenshot } from "../lib/previewAnnotation";
import { observeResize } from "../lib/observeResize";
import { randomUUID } from "../lib/utils";
import {
  cropImageAnnotation,
  deliverableAnnotationPayload,
  deliverableAnnotationTargetLabel,
  type DeliverableAnnotationNote,
  type DeliverableAnnotationPage,
} from "./deliverableAnnotations";

type Surface = "html" | "image";

// The page draws its own marks; hand it the app's accent so they match the rest of the panel.
const accentColor = (container: HTMLElement | null) =>
  (container ? getComputedStyle(container).getPropertyValue("--primary").trim() : "") || undefined;

const framesIn = (container: HTMLElement | null) =>
  container ? Array.from(container.querySelectorAll("iframe")) : [];

function postToFrames(container: HTMLElement | null, message: unknown) {
  for (const frame of framesIn(container)) frame.contentWindow?.postMessage(message, "*");
}

interface DragState {
  readonly startX: number;
  readonly startY: number;
  readonly x: number;
  readonly y: number;
}

/** Converts between an image's natural pixels and the overlay that covers its container. */
function imageGeometry(container: HTMLElement | null) {
  const image = container?.querySelector("img") ?? null;
  if (!container || !image || image.naturalWidth <= 0) return null;
  const box = container.getBoundingClientRect();
  const shown = image.getBoundingClientRect();
  const sx = image.naturalWidth / shown.width;
  const sy = image.naturalHeight / shown.height;
  return {
    image,
    toNatural: (rect: PreviewAnnotationRect): PreviewAnnotationRect => {
      const left = Math.max(shown.left, Math.min(shown.right, box.left + rect.x));
      const top = Math.max(shown.top, Math.min(shown.bottom, box.top + rect.y));
      const right = Math.max(shown.left, Math.min(shown.right, box.left + rect.x + rect.width));
      const bottom = Math.max(shown.top, Math.min(shown.bottom, box.top + rect.y + rect.height));
      return {
        x: (left - shown.left) * sx,
        y: (top - shown.top) * sy,
        width: (right - left) * sx,
        height: (bottom - top) * sy,
      };
    },
    toOverlay: (rect: PreviewAnnotationRect): PreviewAnnotationRect => ({
      x: shown.left - box.left + rect.x / sx,
      y: shown.top - box.top + rect.y / sy,
      width: rect.width / sx,
      height: rect.height / sy,
    }),
  };
}

/**
 * Wraps a deliverable preview with a markup mode: click an element or drag a region in an HTML
 * page, or drag a region on an image, note what should change, then hand the notes to the
 * task's composer as preview annotations.
 */
export function ClubDeliverableAnnotator(props: {
  readonly threadRef: ScopedThreadRef;
  readonly page: DeliverableAnnotationPage;
  readonly surface: Surface;
  readonly canOperate: boolean;
  readonly onOpenConversation: () => void;
  /** Renders the preview's header with the annotate toggle in its action slot. */
  readonly renderHeader: (action: ReactNode) => ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement>(null);
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const [active, setActive] = useState(false);
  const [notes, setNotes] = useState<ReadonlyArray<DeliverableAnnotationNote>>([]);
  const [pending, setPending] = useState<DeliverableAnnotationTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [drag, setDrag] = useState<DragState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [imageMarks, setImageMarks] = useState<
    ReadonlyArray<{ key: string; label: string; rect: PreviewAnnotationRect }>
  >([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and stops the page's markup script with markup mode
  useEffect(() => {
    if (props.surface !== "html") return;
    const container = containerRef.current;
    postToFrames(
      container,
      active && pending === null
        ? deliverableAnnotationStartMessage(accentColor(container))
        : deliverableAnnotationStopMessage(),
    );
  }, [active, pending, props.surface]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the notes into the page so marks scroll with its content
  useEffect(() => {
    if (props.surface !== "html") return;
    const marks = [
      ...notes.map((note, index) => ({ label: String(index + 1), rect: note.target.rect })),
      ...(pending ? [{ label: String(notes.length + 1), rect: pending.rect }] : []),
    ];
    postToFrames(
      containerRef.current,
      deliverableAnnotationMarksMessage(marks, accentColor(containerRef.current)),
    );
  }, [notes, pending, props.surface]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the page's picks while markup is on
  useEffect(() => {
    if (props.surface !== "html" || !active) return;
    const onMessage = (event: MessageEvent) => {
      const fromFrame = framesIn(containerRef.current).some(
        (frame) => frame.contentWindow === event.source,
      );
      if (!fromFrame) return;
      const target = readDeliverableAnnotationTarget(event.data);
      if (target) {
        setPending(target);
        setDraft("");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [active, props.surface]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- image marks follow the rendered image, which only the DOM knows
  useEffect(() => {
    const container = containerRef.current;
    if (props.surface !== "image" || !active || !container) {
      setImageMarks([]);
      return;
    }
    const place = () => {
      const geometry = imageGeometry(container);
      const rects = [
        ...notes.map((note) => ({ key: note.id, rect: note.target.rect })),
        ...(pending ? [{ key: "pending", rect: pending.rect }] : []),
      ];
      setImageMarks(
        geometry
          ? rects.map((mark, index) => ({
              key: mark.key,
              label: String(index + 1),
              rect: geometry.toOverlay(mark.rect),
            }))
          : [],
      );
    };
    place();
    return observeResize(container, place);
  }, [active, notes, pending, props.surface]);

  const targetText = (target: DeliverableAnnotationTarget) => {
    const label = deliverableAnnotationTargetLabel(target);
    if (target.kind !== "region") return label;
    return label ? gt("Region · {label}", { label }) : gt("Region");
  };

  const stop = () => {
    setActive(false);
    setPending(null);
    setDrag(null);
  };

  const addNote = () => {
    if (!pending || !draft.trim()) return;
    const geometry = props.surface === "image" ? imageGeometry(containerRef.current) : null;
    const screenshot = geometry ? cropImageAnnotation(geometry.image, pending.rect) : null;
    setNotes((current) => [
      ...current,
      { id: randomUUID(), target: pending, comment: draft.trim(), screenshot },
    ]);
    setPending(null);
    setDraft("");
  };

  const submit = async () => {
    if (notes.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      const createdAt = new Date().toISOString();
      for (const note of notes) {
        const annotation = deliverableAnnotationPayload(props.page, note, createdAt);
        const capture = capturePreviewAnnotationScreenshot(annotation);
        const kept = capture.status === "failed" ? { ...annotation, screenshot: null } : annotation;
        if (capture.status === "captured") await readComposerImageBytes(capture.file);
        addPreviewAnnotation(props.threadRef, kept);
        if (capture.status === "captured" && kept.screenshot) {
          addImage(props.threadRef, {
            type: "image",
            id: kept.id,
            name: capture.file.name,
            mimeType: capture.file.type,
            sizeBytes: capture.file.size,
            previewUrl: kept.screenshot.dataUrl,
            file: capture.file,
          } satisfies ComposerImageAttachment);
        }
      }
      setNotes([]);
      stop();
      props.onOpenConversation();
    } finally {
      setSubmitting(false);
    }
  };

  const overlayPoint = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const dragRect = (state: DragState): PreviewAnnotationRect => ({
    x: Math.min(state.startX, state.x),
    y: Math.min(state.startY, state.y),
    width: Math.abs(state.x - state.startX),
    height: Math.abs(state.y - state.startY),
  });
  const finishImageDrag = () => {
    if (!drag) return;
    const rect = dragRect(drag);
    setDrag(null);
    const geometry = imageGeometry(containerRef.current);
    if (!geometry || rect.width < 8 || rect.height < 8) return;
    const natural = geometry.toNatural(rect);
    if (natural.width < 4 || natural.height < 4) return;
    setPending({ kind: "region", rect: natural, elements: [] });
    setDraft("");
  };

  const toggle = active ? (
    <div className="flex shrink-0 items-center gap-2">
      <Button size="xs" variant="secondary" onClick={stop}>
        <CheckIcon className="size-3.5" />
        <T>Done</T>
      </Button>
    </div>
  ) : (
    <Button size="xs" variant="ghost" disabled={!props.canOperate} onClick={() => setActive(true)}>
      <MessageSquarePlusIcon className="size-3.5" />
      <T>Annotate</T>
    </Button>
  );

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      {props.renderHeader(toggle)}
      <div ref={containerRef} className="relative flex min-h-0 flex-1 flex-col">
        {props.children}
        {props.surface === "image" && active ? (
          <div
            className="absolute inset-0 cursor-crosshair touch-none"
            onPointerDown={(event) => {
              if (pending) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              const point = overlayPoint(event);
              setDrag({ startX: point.x, startY: point.y, ...point });
            }}
            onPointerMove={(event) => {
              if (!drag) return;
              const point = overlayPoint(event);
              setDrag({ ...drag, ...point });
            }}
            onPointerUp={finishImageDrag}
            onPointerCancel={() => setDrag(null)}
          >
            {imageMarks.map((mark) => (
              <AnnotationMark key={mark.key} label={mark.label} rect={mark.rect} />
            ))}
            {drag ? <AnnotationMark label="" rect={dragRect(drag)} /> : null}
          </div>
        ) : null}
        {active && pending ? (
          <FloatingCard>
            <div className="flex items-center gap-2 px-3 pt-3">
              <NoteBadge label={String(notes.length + 1)} />
              <TargetChip text={targetText(pending)} />
              <span className="flex-1" />
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Cancel")}
                onClick={() => setPending(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <textarea
              autoFocus
              rows={3}
              value={draft}
              placeholder={gt("What should change here?")}
              className="block w-full resize-none bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground/70"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) addNote();
                if (event.key === "Escape") setPending(null);
              }}
            />
            <div className="flex items-center justify-end gap-2 border-t border-border/60 px-3 py-2">
              <Button size="xs" disabled={!draft.trim()} onClick={addNote}>
                <T>Add note</T>
              </Button>
            </div>
          </FloatingCard>
        ) : active && notes.length > 0 ? (
          <FloatingCard>
            <ol className="max-h-56 divide-y divide-border/60 overflow-y-auto">
              {notes.map((note, index) => (
                <li key={note.id} className="flex items-start gap-2.5 px-3 py-2.5">
                  <NoteBadge label={String(index + 1)} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm leading-5 break-words whitespace-pre-wrap">
                      {note.comment}
                    </div>
                    {targetText(note.target) ? (
                      <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                        {targetText(note.target)}
                      </div>
                    ) : null}
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Remove note")}
                    onClick={() => setNotes((current) => current.filter((n) => n.id !== note.id))}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ol>
            <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-2">
              <span className="text-xs text-muted-foreground">
                {gt("{count, plural, one {# note} other {# notes}}", { count: notes.length })}
              </span>
              <Button size="xs" disabled={submitting} onClick={() => void submit()}>
                <SendHorizontalIcon className="size-3.5" />
                <T>Add to conversation</T>
              </Button>
            </div>
          </FloatingCard>
        ) : null}
      </div>
    </div>
  );
}

function FloatingCard(props: { readonly children: ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-3">
      <div className="pointer-events-auto w-full max-w-md overflow-hidden rounded-xl border border-border/70 bg-popover text-popover-foreground shadow-xl">
        {props.children}
      </div>
    </div>
  );
}

function NoteBadge(props: { readonly label: string }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground ring-2 ring-background">
      {props.label}
    </span>
  );
}

function TargetChip(props: { readonly text: string }) {
  if (!props.text) return null;
  return (
    <span className="min-w-0 truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
      {props.text}
    </span>
  );
}

function AnnotationMark(props: { readonly label: string; readonly rect: PreviewAnnotationRect }) {
  return (
    <div
      className="pointer-events-none absolute rounded-md border-2 border-primary bg-primary/5"
      style={{
        left: props.rect.x,
        top: props.rect.y,
        width: props.rect.width,
        height: props.rect.height,
      }}
    >
      {props.label ? (
        <span className="absolute -top-2.5 -left-2.5 flex size-5 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground shadow ring-2 ring-background">
          {props.label}
        </span>
      ) : null}
    </div>
  );
}
