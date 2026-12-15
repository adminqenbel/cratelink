import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/upload/confirm/route";

const mocks = vi.hoisted(() => ({
  scan: vi.fn(), size: vi.fn(), read: vi.fn(), limit: vi.fn(), from: vi.fn(),
}));
vi.mock("@/lib/malware-scanner", () => ({ scanStoredUpload: mocks.scan, SCAN_REQUEST_TIMEOUT_MS: 175_000 }));
vi.mock("@/lib/storage", () => ({ readObjectSize: mocks.size }));
vi.mock("@/lib/request", () => ({ readUploadRequest: mocks.read, requestLimit: mocks.limit }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));

const id = "11111111-2222-4333-8444-555555555555";
const writes: Record<string, unknown>[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  writes.length = 0;
  mocks.limit.mockResolvedValue(null);
  mocks.read.mockResolvedValue({ uploadId: id });
  mocks.size.mockResolvedValue(4);
  mocks.from.mockImplementation(() => {
    const query = {
      select: () => query, eq: () => query, in: () => query, is: () => query, or: () => query,
      update: (values: Record<string, unknown>) => {
        writes.push(values);
        return query;
      },
      maybeSingle: async () => ({ data: {
        id, status: "pending", original_filename: "test.txt", storage_path: "temp/test",
        size_bytes: 4, expiration_minutes: 10, created_at: new Date().toISOString(),
        expires_at: new Date().toISOString(),
      }, error: null }),
    };
    return query;
  });
});

function confirm() {
  return POST(new NextRequest("http://localhost/api/upload/confirm", { method: "POST" }));
}

describe("publishing a new upload", () => {
  it("publishes only after the scanner reports clean", async () => {
    mocks.scan.mockImplementation(async () => {
      expect(writes).toHaveLength(1);
      expect(writes[0]).not.toHaveProperty("status");
      return "clean";
    });

    const response = await confirm();
    expect(response.status).toBe(200);
    expect(writes[1]).toMatchObject({ status: "active", scanned_at: expect.any(String) });
  });

  it.each(["malware", "unsupported"])("keeps %s content private", async (verdict) => {
    mocks.scan.mockResolvedValue(verdict);

    const response = await confirm();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: verdict });
    expect(writes[1]).toEqual({ scan_rejection: verdict, scan_lease_until: null, reserved_bytes: 4 });
    expect(writes.every((write) => write.status !== "active")).toBe(true);
  });

  it("keeps the file pending and releases the lease when scanning is unavailable", async () => {
    mocks.scan.mockRejectedValue(new Error("unavailable"));

    const response = await confirm();
    expect(response.status).toBe(503);
    expect(writes[1]).toEqual({ scan_lease_until: null });
  });
});
