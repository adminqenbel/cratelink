import { afterEach, describe, expect, it, vi } from "vitest";
import { isShareCode, normalizeShareCode } from "@/lib/share-code-format";
import { codeHash, hasCodeProof, mintCodeProof, randomShareCode } from "@/lib/share-codes";
import { generatePublicToken } from "@/lib/token";

afterEach(() => vi.unstubAllEnvs());

describe("share codes", () => {
  it("normalizes spoken or copied codes and only generates the two supported formats", () => {
    const normalized = normalizeShareCode(" jc- 8n ");
    expect(normalized).toBe("JC8N");
    expect(isShareCode(normalized)).toBe(true);
    expect(isShareCode("O180")).toBe(false);
    expect(isShareCode("H3TUC")).toBe(false);
    for (const length of [4, 6] as const) {
      const code = randomShareCode(length);
      expect(code).toHaveLength(length);
      expect(isShareCode(code)).toBe(true);
    }
  });

  it("restricts code issuance to the matching sender proof and keys code hashes separately", () => {
    const token = generatePublicToken();
    vi.stubEnv("SHARE_CODE_SECRET", "a".repeat(64));
    const proof = mintCodeProof(token)!;
    expect(hasCodeProof(token, proof)).toBe(true);
    expect(hasCodeProof(generatePublicToken(), proof)).toBe(false);
    expect(hasCodeProof(token, "fake")).toBe(false);
    const originalHash = codeHash("JC8N");
    vi.stubEnv("SHARE_CODE_SECRET", "b".repeat(64));
    expect(codeHash("JC8N")).not.toBe(originalHash);
    expect(hasCodeProof(token, proof)).toBe(false);
  });
});
