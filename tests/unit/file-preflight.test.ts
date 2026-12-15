import { describe, expect, it } from "vitest";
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
});
