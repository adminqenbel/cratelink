"use client";

import type { UploadTarget } from "./types";

/**
 * Uploads directly to private storage with XMLHttpRequest progress events.
 */
export function uploadFileWithProgress(
  target: UploadTarget,
  file: File,
  onProgress?: (fraction: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", target.url);
    xhr.timeout = 30 * 60 * 1000;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Upload failed (status ${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new Error("The upload connection was interrupted. Try sending this file again."));
    xhr.ontimeout = () => reject(new Error("The upload timed out. Try sending this file again."));
    xhr.onabort = () => reject(new Error("Upload cancelled."));

    xhr.setRequestHeader("x-upsert", "false");
    const form = new FormData();
    form.append("cacheControl", "0");
    form.append("", new Blob([file], { type: "application/octet-stream" }), file.name);
    xhr.send(form);
  });
}
