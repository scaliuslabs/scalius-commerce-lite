/**
 * A 16 x 12 picture of coloured stripes, encoded as JPEG by Apple's own
 * engine (`canvas.toDataURL("image/jpeg", 0.8)` in a WKWebView, macOS, December 2026). Asked
 * for WebP, the same canvas answered PNG. The EXIF and Photoshop blocks in it
 * are the encoder's: every photo an iPhone's browser re-encodes has them.
 */
const APPLE_JPEG =
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAEKADAAQAAAABAAAADAAAAAD/7QA4UGhv"
  + "dG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgADAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//E"
  + "ALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3"
  + "eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYH"
  + "CAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdo"
  + "aWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwQDAwMEBQQE"
  + "BAQFBwUFBQUFBwgHBwcHBwcICAgICAgICAoKCgoKCgsLCwsLDQ0NDQ0NDQ0NDf/bAEMBAgICAwMDBgMDBg0JBwkNDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0N"
  + "DQ0NDQ0NDQ0NDf/dAAQAAf/aAAwDAQACEQMRAD8A3/8AhQI/59v/AB2j/hQI/wCfb/x2vuX+0rj0T/vmj+0rj0T/AL5r/Mb/AIiTnP8AN+LP6G/4mUzPtL71/mf/2Q==";

export const appleJpeg = (): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(APPLE_JPEG), (character) => character.charCodeAt(0));

/** The same picture as a phone's camera app would send it untouched: a place, a comment, a turn and a second picture behind it. */
export function cameraJpeg(turn = 1): Uint8Array<ArrayBuffer> {
  const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
  const block = (marker: number, data: number[]) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff, ...data];
  // Little-endian on purpose: Apple's own blocks are big-endian.
  const exif = [...text("Exif\0\0II"), 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0, ...text("GPS 23.8103N 90.4125E")];
  return Uint8Array.from([
    0xff, 0xd8,
    ...block(0xe1, exif),
    ...block(0xe2, text("MPF\0GPS 23.8103N")),
    ...block(0xe9, text("GPS 23.8103N in a block nobody knows")),
    ...block(0xfe, text("GPS 23.8103N")),
    ...appleJpeg().subarray(2),
    0xff, 0xd8, ...text("GPS 23.8103N"), 0xff, 0xd9,
  ]);
}
