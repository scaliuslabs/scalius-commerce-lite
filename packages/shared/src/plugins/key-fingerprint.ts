/**
 * A key id as people compare it: `1a2b 3c4d 5e6f 7a8b`. The id is the first
 * 64 bits of the public key's SHA-256, so it identifies the key; the
 * developer name beside it is only the signer's own label. The CLI prints it
 * at keygen and pack, and the dashboard shows it before a store trusts a key.
 */
export function pluginKeyFingerprint(keyId: string): string {
  return keyId.toLowerCase().replace(/(.{4})(?=.)/g, "$1 ");
}
