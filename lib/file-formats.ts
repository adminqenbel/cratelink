import formats from "./file-formats.json";

const extensions = Object.keys(formats);

export const SUPPORTED_FILE_ACCEPT = extensions.map((extension) => `.${extension}`).join(",");
export const UNSUPPORTED_FILE_MESSAGE = "Choose a supported document, image, audio or video file, or a ZIP containing supported files.";

export function supportedFileFormat(filename: string): string[] | undefined {
  const lastDot = filename.lastIndexOf(".");
  const extension = filename.slice(lastDot + 1).trimEnd().toLowerCase();
  return lastDot > 0 && Object.hasOwn(formats, extension) ? formats[extension as keyof typeof formats] : undefined;
}

export function isSupportedFilename(filename: string): boolean {
  return supportedFileFormat(filename) !== undefined;
}
