// src/integrations/email/smtp-message.ts
// One email as an SMTP server takes it (RFC 5322, 2045 to 2047). Everything
// in it is printable ASCII with lines of at most 998 characters: names and
// subjects that are not go as encoded words, both parts as quoted-printable
// (base64 text reads as disguised to spam filters). A control character never
// reaches a header, so no name, subject or address can add one.

import { sha256HexSync } from "@scalius/shared/hash";
import { domainOf, headerAddress, headerText, type EmailMessage } from "./message";

const QP_LINE = 76;
/** RFC 5322 allows 998; an unsubscribe address longer than that cannot be written. */
const HEADER_LINE = 998;

/** RFC 2045 quoted-printable, its line breaks CRLF. */
function quotedPrintable(text: string): string {
  return text.replace(/\0/g, "").split(/\r\n|\r|\n/).map((line) => {
    const bytes = new TextEncoder().encode(line);
    let out = "";
    let width = 0;
    bytes.forEach((byte, index) => {
      const last = index === bytes.length - 1;
      const plain = (byte > 32 && byte < 127 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
      const piece = plain ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      // The line's last character needs no room for a soft break after it.
      if (width + piece.length > QP_LINE - (last ? 0 : 1)) {
        out += "=\r\n";
        width = 0;
      }
      out += piece;
      width += piece.length;
    });
    return out;
  }).join("\r\n");
}

const part = (type: string, body: string) => [
  `Content-Type: text/${type}; charset=utf-8`,
  "Content-Transfer-Encoding: quoted-printable",
  "",
  quotedPrintable(body),
].join("\r\n");

/** `Fri, 01 Jan 2027 10:00:00 +0000` */
const dateHeader = (now: Date) => now.toUTCString().replace(/GMT$/, "+0000");

/** The message and its Message-ID. The addresses are checked by whoever hands it over (`send`), before anything is sent. */
export function writeMessage({ to, from, replyTo, subject, html, text, headers = {}, idempotencyKey }: EmailMessage, now = new Date()): { messageId: string; data: string } {
  // Every try of a message carries the same Message-ID, by which a mailbox knows a copy.
  const unique = idempotencyKey ? sha256HexSync(idempotencyKey).slice(0, 40) : crypto.randomUUID();
  const messageId = `<${unique}@${domainOf(from.email)}>`;
  const boundary = `=_${unique.slice(0, 24)}`;
  const lines = [
    `From: ${headerAddress(from)}`,
    `To: ${to}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${headerText(subject)}`,
    `Date: ${dateHeader(now)}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value.trim()}`)
      .filter((line) => line.length <= HEADER_LINE && /^[\x20-\x7e]+$/.test(line)),
  ];
  const body = text === undefined ? part("html", html) : [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    part("plain", text),
    `--${boundary}`,
    part("html", html),
    `--${boundary}--`,
  ].join("\r\n");
  return { messageId, data: `${lines.join("\r\n")}\r\n${body}\r\n` };
}
