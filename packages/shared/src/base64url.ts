/** Bytes as unpadded base64url. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of base64url or base64, padded or not. Throws on any other text. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (character) => character.charCodeAt(0));
}

/** Text (UTF-8) as unpadded base64url. */
export function textToBase64Url(text: string): string {
  return bytesToBase64Url(new TextEncoder().encode(text));
}

/** The text `textToBase64Url` wrote. Throws on base64url that is not UTF-8 text. */
export function base64UrlToText(value: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(base64UrlToBytes(value));
}
