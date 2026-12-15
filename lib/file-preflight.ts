import { fileTypeFromBuffer } from "file-type";
import { supportedFileFormat } from "./file-formats";

const SAMPLE_BYTES = 64 * 1024;
const ZIP_FORMATS = new Set(["zip", "docx", "xlsx", "pptx"]);

/** Fast browser feedback. The private scanner checks the complete object before sharing. */
export async function matchesFileFormat(file: File): Promise<boolean> {
  const supported = supportedFileFormat(file.name);
  if (!supported || file.size === 0) return false;

  try {
    const sample = new Uint8Array(await file.slice(0, SAMPLE_BYTES).arrayBuffer());
    const extension = file.name.slice(file.name.lastIndexOf(".") + 1).trimEnd().toLowerCase();
    if (ZIP_FORMATS.has(extension)) {
      return sample[0] === 0x50 && sample[1] === 0x4b && sample[2] === 0x03 && sample[3] === 0x04;
    }
    if (extension === "txt" || extension === "csv") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: sample.byteLength < file.size });
      const hasControls = [...text].some((character) => {
        const point = character.charCodeAt(0);
        return (point < 32 && !"\t\n\r".includes(character)) || point === 127;
      });
      return !hasControls && !/^(?:#!|<!doctype\s+html|<html\b|<script\b|<svg\b|<\?xml\b)/i.test(text.trimStart());
    }

    const detected = await fileTypeFromBuffer(sample);
    return detected !== undefined && supported.includes(detected.mime);
  } catch {
    return false;
  }
}
