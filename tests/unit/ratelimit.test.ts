import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIpFrom } from "@/lib/ratelimit";

describe("clientIpFrom", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses the Cloudflare address only when explicitly configured", () => {
    const headers = new Headers({
      "CF-Connecting-IP": "2001:db8::1",
      "X-Forwarded-For": "192.0.2.1",
    });
    vi.stubEnv("TRUST_CLOUDFLARE_IP", "0");
    vi.stubEnv("VERCEL", "0");
    expect(clientIpFrom(headers)).toBe("unknown");
    vi.stubEnv("TRUST_CLOUDFLARE_IP", "1");
    expect(clientIpFrom(headers)).toBe("2001:db8::1");
  });

  it("ignores malformed addresses and untrusted forwarding headers", () => {
    vi.stubEnv("TRUST_CLOUDFLARE_IP", "1");
    const headers = new Headers({
      "CF-Connecting-IP": "192.0.2.1, 192.0.2.2",
      "X-Real-IP": "192.0.2.3",
    });
    expect(clientIpFrom(headers)).toBe("unknown");
  });
});
