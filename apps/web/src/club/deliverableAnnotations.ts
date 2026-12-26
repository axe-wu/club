import type { PreviewAnnotationPayload, PreviewAnnotationRect } from "@t3tools/contracts";
import type { DeliverableAnnotationTarget } from "@t3tools/shared/deliverableAnnotation";

/** What the agent should open to act on a note: a workspace path, or a rendered page's name. */
export interface DeliverableAnnotationPage {
  readonly url: string;
  readonly title: string;
}

export interface DeliverableAnnotationNote {
  readonly id: string;
  readonly target: DeliverableAnnotationTarget;
  readonly comment: string;
  readonly screenshot: PreviewAnnotationPayload["screenshot"];
}

export function deliverableAnnotationPage(input: {
  readonly cwd: string | null;
  readonly relativePath?: string;
  readonly name: string;
}): DeliverableAnnotationPage {
  if (input.relativePath === undefined) return { url: input.name, title: input.name };
  const root = input.cwd?.replace(/[\\/]+$/, "");
  return {
    url: root ? `${root}/${input.relativePath}` : input.relativePath,
    title: input.name,
  };
}

const roundRect = (rect: PreviewAnnotationRect): PreviewAnnotationRect => ({
  x: Math.round(rect.x),
  y: Math.round(rect.y),
  width: Math.round(rect.width),
  height: Math.round(rect.height),
});

/** Reuses the browser preview's annotation shape, so the agent reads one familiar format. */
export function deliverableAnnotationPayload(
  page: DeliverableAnnotationPage,
  note: DeliverableAnnotationNote,
  createdAt: string,
): PreviewAnnotationPayload {
  const elements = note.target.elements.map((element, index) => ({
    id: `${note.id}:element:${index}`,
    rect: roundRect(element.rect),
    element: {
      pageUrl: page.url,
      pageTitle: page.title,
      tagName: element.tagName,
      selector: element.selector || null,
      htmlPreview: element.html || element.text,
      componentName: null,
      source: null,
      stack: [],
      styles: "",
      pickedAt: createdAt,
    },
  }));
  return {
    id: note.id,
    pageUrl: page.url,
    pageTitle: page.title,
    comment: note.comment,
    elements,
    regions:
      note.target.kind === "region"
        ? [{ id: `${note.id}:region`, rect: roundRect(note.target.rect) }]
        : [],
    strokes: [],
    styleChanges: [],
    screenshot: note.screenshot,
    createdAt,
  };
}

/** A short description of the marked element, for the notes list. */
export function deliverableAnnotationTargetLabel(target: DeliverableAnnotationTarget): string {
  const first = target.elements[0];
  if (!first) return "";
  const text = first.text.length > 32 ? `${first.text.slice(0, 31)}…` : first.text;
  const more = target.elements.length > 1 ? ` +${target.elements.length - 1}` : "";
  return `${text ? `${first.tagName} “${text}”` : first.tagName}${more}`;
}

/**
 * Crops the marked region out of a loaded image and outlines it. Returns null when the image
 * is cross-origin without CORS, since a tainted canvas cannot be read.
 */
export function cropImageAnnotation(
  image: HTMLImageElement,
  rect: PreviewAnnotationRect,
): PreviewAnnotationPayload["screenshot"] {
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  if (naturalWidth <= 0 || naturalHeight <= 0) return null;
  const pad = Math.round(Math.max(rect.width, rect.height) * 0.25);
  const cropRect = {
    x: Math.max(0, Math.round(rect.x - pad)),
    y: Math.max(0, Math.round(rect.y - pad)),
    width: 0,
    height: 0,
  };
  cropRect.width = Math.min(naturalWidth, Math.round(rect.x + rect.width + pad)) - cropRect.x;
  cropRect.height = Math.min(naturalHeight, Math.round(rect.y + rect.height + pad)) - cropRect.y;
  if (cropRect.width <= 0 || cropRect.height <= 0) return null;
  const scale = Math.min(1, 1600 / Math.max(cropRect.width, cropRect.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(cropRect.width * scale));
  canvas.height = Math.max(1, Math.round(cropRect.height * scale));
  const context = canvas.getContext("2d");
  if (!context) return null;
  try {
    context.drawImage(
      image,
      cropRect.x,
      cropRect.y,
      cropRect.width,
      cropRect.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    context.strokeStyle = "#e8590c";
    context.lineWidth = Math.max(2, Math.round(3 * scale));
    context.strokeRect(
      (rect.x - cropRect.x) * scale,
      (rect.y - cropRect.y) * scale,
      rect.width * scale,
      rect.height * scale,
    );
    return {
      dataUrl: canvas.toDataURL("image/png"),
      width: canvas.width,
      height: canvas.height,
      cropRect,
    };
  } catch {
    return null;
  }
}
