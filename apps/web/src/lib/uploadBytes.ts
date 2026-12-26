import { msg } from "gt-react";
import { m } from "../i18n/messages";
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
export function uploadBytes(input: {
  readonly url: string;
  readonly file: Blob;
  readonly mimeType: string;
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: number) => void;
}): Promise<void> {
  const xhr = new XMLHttpRequest();
  return new Promise<void>((resolve, reject) => {
    xhr.open("POST", input.url, true);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.setRequestHeader("Content-Type", input.mimeType);
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        input.onProgress?.(event.loaded / event.total);
      }
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(m(msg("Upload rejected ({status})", { status: xhr.status }))));
      }
    });
    xhr.addEventListener("error", () => reject(new Error(m(msg("Upload failed")))));
    xhr.addEventListener("timeout", () => reject(new Error(m(msg("Upload timed out")))));
    xhr.addEventListener("abort", () => reject(new Error(m(msg("Upload cancelled")))));
    input.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(input.file);
  });
}
