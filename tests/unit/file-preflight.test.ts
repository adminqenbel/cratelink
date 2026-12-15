import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { matchesFileFormat } from "@/lib/file-preflight";

const png = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=", "base64",
));

describe("browser file format preflight", () => {
  it("accepts real image bytes regardless of the browser-provided MIME type", async () => {
    const file = new File([png], "photo.PNG", { type: "application/octet-stream" });
    await expect(matchesFileFormat(file)).resolves.toBe(true);
  });

  it("rejects a supported suffix when the bytes show a different format", async () => {
    const file = new File([png], "photo.pdf", { type: "application/pdf" });
    await expect(matchesFileFormat(file)).resolves.toBe(false);
  });

  it("allows UTF-8 text while rejecting binaries and obvious active documents with text suffixes", async () => {
    await expect(matchesFileFormat(new File(["name,city\nAnu,Chennai\n"], "details.csv"))).resolves.toBe(true);
    await expect(matchesFileFormat(new File(["<html><p>Page</p></html>"], "page.txt"))).resolves.toBe(false);
    await expect(matchesFileFormat(new File([png], "nontext.txt"))).resolves.toBe(false);
    await expect(matchesFileFormat(new File(["some contents"], "attachment.unknown"))).resolves.toBe(false);
  });

  it("rejects unsupported ZIP entries and distinguishes Office packages from a generic ZIP", async () => {
    const textArchive = new Uint8Array(zipSync({ "test.txt": strToU8("Example") }));
    const unknownArchive = new Uint8Array(zipSync({ "test.unknown": strToU8("Example") }));
    const officeArchive = new Uint8Array(zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "_rels/.rels": strToU8("<Relationships/>"),
      "word/document.xml": strToU8("<document/>"),
    }));
    await expect(matchesFileFormat(new File([textArchive], "test.zip"))).resolves.toBe(true);
    await expect(matchesFileFormat(new File([unknownArchive], "test.zip"))).resolves.toBe(false);
    await expect(matchesFileFormat(new File([textArchive], "test.docx"))).resolves.toBe(false);
    await expect(matchesFileFormat(new File([officeArchive], "test.docx"))).resolves.toBe(true);
  });
});
