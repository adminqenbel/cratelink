import { afterEach, describe, expect, it, vi } from "vitest";
import { signDownload, signUpload } from "@/lib/storage";

const path = "r2/2026/12/14/12/test-key";

describe("R2 capabilities", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("signs the size and write-once attachment headers while keeping Content-Length browser-managed", async () => {
    vi.stubEnv("R2_ACCOUNT_ID", "a".repeat(32));
    vi.stubEnv("R2_BUCKET_NAME", "cratelink-files");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test-id");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");

    const target = await signUpload(path, 42, "résumé.pdf");
    expect(target.backend).toBe("r2");
    if (target.backend !== "r2") throw new Error("Expected an R2 upload target.");
    const url = new URL(target.url);
    expect(url.hostname).toBe(`${"a".repeat(32)}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/cratelink-files/${path}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("1800");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "cache-control;content-disposition;content-length;content-type;host;if-none-match"
    );
    expect(target.headers["Content-Length"]).toBeUndefined();
    expect(target.headers["If-None-Match"]).toBe("*");
    expect(target.headers["Content-Disposition"]).toContain("attachment; filename=");
    expect(target.headers["Content-Disposition"]).toContain("r%C3%A9sum%C3%A9.pdf");
    expect(target.url).not.toContain("test-secret");

    const download = new URL(await signDownload(path, "résumé.pdf"));
    expect(download.pathname).toBe(url.pathname);
    expect(download.searchParams.get("X-Amz-Expires")).toBe("60");
  });
});
