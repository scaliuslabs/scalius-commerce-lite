import { sha256Hex } from "@scalius/shared/hash";

const encoder = new TextEncoder();

/** Compares two strings without leaking where they differ (their lengths may): for digests and signatures of a fixed length. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

/** Compares two secrets: both are hashed first, so neither length nor content leaks through timing. */
export async function timingSafeCompare(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return constantTimeEqual(left, right);
}
