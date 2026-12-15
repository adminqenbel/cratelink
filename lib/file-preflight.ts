import { fileTypeFromBuffer } from "file-type";
import { supportedFileFormat } from "./file-formats";
import { isArchiveExtension, matchesArchiveDirectory } from "./archive-format";

export const FILE_FORMAT_SAMPLE_BYTES = 64 * 1024;

export async function matchesFileFormat(file: File): Promise<boolean> {
  try {
    const sample = new Uint8Array(await file.slice(0, FILE_FORMAT_SAMPLE_BYTES).arrayBuffer());
    return await matchesFileFormatSample(file.name, file.size, sample)
      && await matchesArchiveDirectory(file.name, file.size, async (offset, length) =>
        new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
      );
  } catch {
    return false;
  }
}

/** Check a bounded prefix both before upload and on the stored object before publication. */
export async function matchesFileFormatSample(filename: string, size: number, sample: Uint8Array): Promise<boolean> {
  const supported = supportedFileFormat(filename);
  if (!supported || size <= 0 || sample.length !== Math.min(size, FILE_FORMAT_SAMPLE_BYTES)) return false;

  try {
    const extension = filename.slice(filename.lastIndexOf(".") + 1).trimEnd().toLowerCase();
    if (isArchiveExtension(extension)) {
      return sample[0] === 0x50 && sample[1] === 0x4b && sample[2] === 0x03 && sample[3] === 0x04;
    }
    if (extension === "txt" || extension === "csv") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: sample.byteLength < size });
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
