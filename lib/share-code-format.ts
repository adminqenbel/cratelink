export const SHARE_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const SHARE_CODE_MINUTES = { 4: 10, 6: 24 * 60 } as const;
export type ShareCodeLength = keyof typeof SHARE_CODE_MINUTES;

export function normalizeShareCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]/g, "");
}

export function isShareCode(value: string): boolean {
  return (value.length === 4 || value.length === 6)
    && [...value].every((character) => SHARE_CODE_ALPHABET.includes(character));
}
