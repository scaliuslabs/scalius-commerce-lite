// src/integrations/email/smtp.ts
// The merchant's own mail server (RFC 5321, 3207 and 4954) over the runtime's
// outbound TCP socket. It is built in because an app can only make https
// calls. What holds for every server:
//
// - The password goes only over TLS: from the first byte on port 465, after
//   STARTTLS on 587. A server without it gets nothing. The runtime checks the
//   certificate against the name the merchant typed, and that cannot be
//   turned off. It reaches no private address, no port 25 and no address of
//   Cloudflare's own network
//   (developers.cloudflare.com/workers/runtime-apis/tcp-sockets).
// - A refusal before the message was taken is certain. Once its last line is
//   sent, no answer means it may have gone: it is never sent again.
// - Every wait ends (`SMTP_LIMITS`), so a dead server holds no request.
// - The server may be any the merchant typed: of its answers only the two
//   numeric codes are ever kept or shown, never its words.

import { publicServerName } from "@scalius/shared/server-name";
import { countOutsideRequest } from "@scalius/database/read-observer";
import { MAX_PROVIDER_TIMEOUT_MS, withDeadline } from "../provider-fetch";
import { domainOf, EmailFailure, type CheckEmailSender, type EmailProblem, type SendEmailWith } from "./message";
import { writeMessage } from "./smtp-message";

export interface SmtpServer {
  host: string;
  /** 465 speaks TLS from the first byte, 587 after STARTTLS. */
  port: number;
  user: string;
  password: string;
}

/** RFC 3463 codes that are about the store's sender wherever they come (5.7.60 and 5.2.252 are Microsoft's "may not send as this address"). */
const SENDER_REFUSED = new Set(["5.1.7", "5.1.8", "5.7.60", "5.2.252"]);

/** The longest waits in ms: for one answer, until the message itself may be sent, and for everything. */
export interface SmtpLimits { answer: number; greeting: number; total: number }
const SMTP_LIMITS: SmtpLimits = { answer: 8_000, greeting: 12_000, total: MAX_PROVIDER_TIMEOUT_MS };
/** An answer is a few short lines; a server that goes on is none. */
const MAX_ANSWER = 16_384;

/** The part of `cloudflare:sockets` a conversation needs. */
export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  closed: Promise<unknown>;
  close(): Promise<void>;
  startTls(): SmtpSocket;
}
export type SmtpConnect = (address: { hostname: string; port: number }, options: { secureTransport: "on" | "starttls"; allowHalfOpen: false }) => SmtpSocket;

interface Answer { code: number; detail: string; lines: string[] }

/**
 * A mailbox's own day is used up: Gmail's 550 5.4.5, and what the others say
 * only in words ("454 Throttling failure: Daily message quota exceeded"). A
 * reader who gets too much (4.2.1, 5.2.1) is about that one message.
 */
const dayUsedUp = ({ detail, lines }: Answer) => detail === "5.4.5" || lines.some((line) => /\bdaily\b.{0,60}\b(?:limit|quota)\b/i.test(line));

const problem = (kind: EmailProblem, answer?: Answer) => new EmailFailure(kind, answer && [answer.code, answer.detail].filter(Boolean).join(" "));

/** The answer when it is the one hoped for (2xx, or 3xx for "go on"); a 4xx is a busy server, anything else refuses what was asked. */
function taken(answer: Answer, hoped: 2 | 3, refusal: EmailProblem): Answer {
  const kind = Math.floor(answer.code / 100);
  if (kind === hoped) return answer;
  if (dayUsedUp(answer)) throw problem("limit", answer);
  if (kind === 4) throw problem("busy", answer);
  if (answer.detail === "5.7.9") throw problem("app_password", answer);
  if (answer.code === 530 || answer.code === 535) throw problem("key", answer);
  throw problem(SENDER_REFUSED.has(answer.detail) ? "sender" : refusal, answer);
}

/** One plain ASCII address. Anything else could end its command or its header, or needs extensions few servers have. */
const plainAddress = (address: string) => address.length <= 254 && /^[!-~]+$/.test(address) && /^[^<>()[\]\\,;:"@]+@[A-Za-z0-9.-]+$/.test(address);

class Line {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private received = "";

  constructor(private socket: SmtpSocket) {
    // What breaks shows in the read or write that waits for it.
    socket.opened.catch(() => undefined);
    socket.closed.catch(() => undefined);
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async write(text: string, ms: number): Promise<void> {
    await withDeadline(this.writer.write(new TextEncoder().encode(text)), ms);
  }

  async answer(ms: number): Promise<Answer> {
    const until = Date.now() + ms;
    const lines: string[] = [];
    for (let size = 0; size <= MAX_ANSWER;) {
      const end = this.received.indexOf("\n");
      if (end < 0) {
        const { value, done } = await withDeadline(this.reader.read(), until - Date.now());
        if (done) break;
        size += value.length;
        for (const byte of value) this.received += String.fromCharCode(byte);
        continue;
      }
      const line = this.received.slice(0, end).replace(/\r$/, "");
      this.received = this.received.slice(end + 1);
      const read = /^([2-5]\d\d)(?:([ -])(.*))?$/.exec(line);
      if (!read) break;
      lines.push(read[3] ?? "");
      if (read[2] !== "-") return { code: Number(read[1]), detail: /^[245]\.\d{1,3}\.\d{1,3}(?= |$)/.exec(lines[0]!)?.[0] ?? "", lines };
    }
    throw new Error("The server closed the line or speaks something else.");
  }

  /** The same line under TLS. What was sent before it is not from the secured server, so nothing may be left over. */
  async secure(ms: number): Promise<Line> {
    if (this.received) throw new Error("The server sent more than it was asked for before TLS.");
    this.reader.releaseLock();
    this.writer.releaseLock();
    const socket = this.socket.startTls();
    this.socket = socket;
    const line = new Line(socket);
    await withDeadline(socket.opened, ms);
    return line;
  }

  async close(): Promise<void> {
    await this.write("QUIT\r\n", 500).catch(() => undefined);
    void this.socket.close().catch(() => undefined);
  }
}

async function runtimeConnect(): Promise<SmtpConnect> {
  try {
    return (await import("cloudflare:sockets")).connect as unknown as SmtpConnect;
  } catch {
    throw problem("unavailable");
  }
}

const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/**
 * Signs in to the server and hands it one message. Without a message it stops
 * once the server has accepted the password and the sender address, so
 * nothing is sent.
 */
export async function converse(
  server: SmtpServer,
  from: string,
  message: { to: string; data: string } | null,
  { connect, limits = SMTP_LIMITS }: { connect?: SmtpConnect; limits?: SmtpLimits } = {},
): Promise<void> {
  const hostname = publicServerName(server.host);
  if (!hostname || (server.port !== 465 && server.port !== 587) || !plainAddress(from)) throw problem("name");
  if (message && !plainAddress(message.to)) throw problem("recipient");
  const open = connect ?? await runtimeConnect();

  const started = Date.now();
  const implicit = server.port === 465;
  let line: Line | undefined;
  /** Where the line broke tells what it means: `securing`, its certificate or name; `handed over`, the message may have gone. */
  let stage: "talking" | "securing" | "handed over" = "talking";
  const left = () => (stage === "handed over" ? started + limits.total : Math.min(Date.now() + limits.answer, started + limits.greeting)) - Date.now();
  const ask = async (command: string) => {
    await line!.write(`${command}\r\n`, left());
    return line!.answer(left());
  };
  const hello = async () => taken(await ask(`EHLO ${domainOf(from)}`), 2, "refused").lines.map((offer) => offer.trim().toUpperCase());

  try {
    countOutsideRequest();
    const socket = open({ hostname, port: server.port }, { secureTransport: implicit ? "on" : "starttls", allowHalfOpen: false });
    line = new Line(socket);
    await withDeadline(socket.opened, left());
    taken(await line.answer(left()), 2, "refused");
    let offers = await hello();
    if (!implicit) {
      if (!offers.includes("STARTTLS")) throw problem("insecure");
      taken(await ask("STARTTLS"), 2, "insecure");
      stage = "securing";
      line = await line.secure(left());
      stage = "talking";
      offers = await hello();
    }

    const logins = new Set(offers.flatMap((offer) => /^AUTH[ =](.*)$/.exec(offer)?.[1]!.split(/[ =]+/) ?? []));
    if (logins.has("PLAIN")) taken(await ask(`AUTH PLAIN ${base64(`\0${server.user}\0${server.password}`)}`), 2, "key");
    else if (logins.has("LOGIN")) {
      taken(await ask("AUTH LOGIN"), 3, "key");
      taken(await ask(base64(server.user)), 3, "key");
      taken(await ask(base64(server.password)), 2, "key");
    } else throw problem("no_login");

    taken(await ask(`MAIL FROM:<${from}>`), 2, "sender");
    if (!message) return;
    taken(await ask(`RCPT TO:<${message.to}>`), 2, "recipient");
    taken(await ask("DATA"), 3, "message");
    // A server drops a message whose last line never came, so until then nothing has gone.
    await line.write(message.data.replace(/^\./gm, ".."), left());
    stage = "handed over";
    taken(await ask("."), 2, "message");
  } catch (error) {
    if (error instanceof EmailFailure) throw error;
    if (stage === "handed over") throw problem("unconfirmed");
    // On port 465 the runtime tells a bad certificate and a dead server with the same words.
    throw problem(stage === "securing" ? "insecure" : "unreachable");
  } finally {
    await line?.close();
  }
}

export const send: SendEmailWith<SmtpServer> = async (server, message) => {
  const { messageId, data } = writeMessage(plainAddress(message.replyTo ?? "") ? message : { ...message, replyTo: undefined });
  await converse(server, message.from.email, { to: message.to, data });
  return { providerRef: messageId, rawStatus: "accepted" };
};

/** The server takes the password and lets this account send from the address. */
export const check: CheckEmailSender<SmtpServer> = async (server, from) => {
  await converse(server, from, null);
  return {};
};
