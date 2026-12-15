import { isSupportedFilename } from "./file-formats";

const OFFICE_PARTS: Record<string, string> = {
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
  pptx: "ppt/presentation.xml",
};
const FOOTER_BYTES = 22;
const MAX_COMMENT_BYTES = 65_535;
const MAX_DIRECTORY_BYTES = 128 * 1024;
const MAX_ENTRIES = 512;

export function isArchiveExtension(extension: string): boolean {
  return extension === "zip" || Object.hasOwn(OFFICE_PARTS, extension);
}

/** Verify the bounded ZIP directory without extracting or executing any archive entry. */
export async function matchesArchiveDirectory(
  filename: string,
  size: number,
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<boolean> {
  const extension = filename.slice(filename.lastIndexOf(".") + 1).trimEnd().toLowerCase();
  if (!isArchiveExtension(extension)) return true;
  if (size < FOOTER_BYTES) return false;

  const tailOffset = Math.max(0, size - FOOTER_BYTES - MAX_COMMENT_BYTES);
  const tail = await read(tailOffset, size - tailOffset);
  const footer = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let end = tail.length - FOOTER_BYTES;
  while (end >= 0 && (footer.getUint32(end, true) !== 0x06054b50
    || end + FOOTER_BYTES + footer.getUint16(end + 20, true) !== tail.length)) end--;
  if (end < 0 || footer.getUint16(end + 4, true) || footer.getUint16(end + 6, true)) return false;

  const count = footer.getUint16(end + 10, true);
  const directorySize = footer.getUint32(end + 12, true);
  const directoryOffset = footer.getUint32(end + 16, true);
  if (!count || count > MAX_ENTRIES || count !== footer.getUint16(end + 8, true)
    || directorySize < count * 46 || directorySize > MAX_DIRECTORY_BYTES
    || directoryOffset + directorySize > tailOffset + end) return false;

  const bytes = directoryOffset >= tailOffset
    ? tail.subarray(directoryOffset - tailOffset, directoryOffset - tailOffset + directorySize)
    : await read(directoryOffset, directorySize);
  const directory = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = new Set<string>();
  const decoder = new TextDecoder();
  const officePart = OFFICE_PARTS[extension];
  let position = 0;
  let files = 0;

  for (let index = 0; index < count; index++) {
    if (position + 46 > bytes.length || directory.getUint32(position, true) !== 0x02014b50) return false;
    const flags = directory.getUint16(position + 8, true);
    const unixFileType = directory.getUint32(position + 38, true) >>> 28;
    const isSpecialFile = directory.getUint8(position + 5) === 3 && ![0, 4, 8].includes(unixFileType);
    const nameLength = directory.getUint16(position + 28, true);
    const endName = position + 46 + nameLength;
    const next = endName + directory.getUint16(position + 30, true) + directory.getUint16(position + 32, true);
    if (!nameLength || next > bytes.length || (flags & 0x41) || isSpecialFile
      || directory.getUint32(position + 42, true) >= directoryOffset) return false;

    const name = decoder.decode(bytes.subarray(position + 46, endName));
    position = next;
    const normalizedName = name.replace(/\/$/, "");
    if (normalizedName.split("/").some((part) => !part || part === "." || part === "..")
      || /[:\\]/.test(name) || name.includes("\0") || names.has(normalizedName)) return false;
    names.add(normalizedName);
    if (name.endsWith("/")) continue;

    files++;
    if (!officePart && (!isSupportedFilename(name) || /\.zip$/i.test(name))) return false;
  }

  return files > 0 && position === bytes.length && (!officePart
    || (names.has("[Content_Types].xml") && names.has("_rels/.rels") && names.has(officePart)));
}
