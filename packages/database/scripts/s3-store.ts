// The four S3 calls a backup needs (put, get, list, delete), signed with
// Signature Version 4 over node:http(s). Works with any S3-compatible bucket:
// R2 in another account, AWS S3, Backblaze B2, MinIO.
import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";

export interface S3Location {
  /** `https://<endpoint>/<bucket>[/<prefix>]` */
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

export interface S3Object {
  key: string;
  size: number;
  etag: string;
  modifiedAt: string;
}

const EMPTY_SHA256 = createHash("sha256").digest("hex");
/** One PUT holds at most 5 GiB on every provider; the tool does not do multipart. */
export const S3_MAX_PUT_BYTES = 5 * 1024 ** 3;
const ATTEMPTS = 4;

const uriEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** The `Authorization` header of one request. `headers` are lower-case and all signed. */
export function signS3Request(input: {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadSha256: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}): string {
  const date = input.headers["x-amz-date"]!;
  const names = Object.keys(input.headers).sort();
  const canonical = [
    input.method,
    input.path,
    canonicalQuery(input.query),
    ...names.map((name) => `${name}:${input.headers[name]!.trim()}`),
    "",
    names.join(";"),
    input.payloadSha256,
  ].join("\n");
  const scope = `${date.slice(0, 8)}/${input.region}/s3/aws4_request`;
  const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();
  const key = [input.region, "s3", "aws4_request"].reduce(hmac, hmac(`AWS4${input.secretAccessKey}`, date.slice(0, 8)));
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonical).digest("hex")].join("\n")).toString("hex");
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
}

const canonicalQuery = (query: Record<string, string>) =>
  Object.keys(query).sort().map((name) => `${uriEncode(name)}=${uriEncode(query[name]!)}`).join("&");

const xmlText = (value: string) =>
  value.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, name: string) =>
    ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name.toLowerCase()]
    ?? String.fromCodePoint(name[1]!.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))));
const xmlField = (xml: string, name: string) => {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return match ? xmlText(match[1]!) : "";
};

async function readText(stream: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

class S3StatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class S3Store {
  readonly #base: URL;
  readonly #bucketPath: string;
  readonly #prefix: string;

  constructor(readonly location: S3Location) {
    this.#base = new URL(location.url);
    const [bucket, ...prefix] = this.#base.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (!bucket) throw new Error("The bucket URL must be https://<endpoint>/<bucket>[/<prefix>].");
    if (this.#base.username || this.#base.search) throw new Error("The bucket URL must carry no credentials or query.");
    if (this.#base.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(this.#base.hostname)) {
      throw new Error("The bucket URL must use https.");
    }
    this.#bucketPath = `/${uriEncode(bucket)}`;
    this.#prefix = prefix.length ? `${prefix.join("/")}/` : "";
  }

  async #once<T>(method: string, key: string | null, query: Record<string, string>, body: { path: string; bytes: number; sha256: string } | null, extra: Record<string, string>, read: (response: IncomingMessage) => Promise<T>): Promise<T> {
    const path = key === null ? this.#bucketPath : `${this.#bucketPath}/${(this.#prefix + key).split("/").map(uriEncode).join("/")}`;
    const payloadSha256 = body?.sha256 ?? EMPTY_SHA256;
    const headers: Record<string, string> = {
      ...extra,
      host: this.#base.host,
      "x-amz-content-sha256": payloadSha256,
      "x-amz-date": new Date().toISOString().replace(/[-:]|\.\d{3}/g, ""),
      ...(body ? { "content-length": String(body.bytes) } : {}),
    };
    headers.authorization = signS3Request({
      method, path, query, headers, payloadSha256,
      accessKeyId: this.location.accessKeyId,
      secretAccessKey: this.location.secretAccessKey,
      region: this.location.region ?? "auto",
    });
    const queryText = canonicalQuery(query);
    return new Promise<T>((resolve, reject) => {
      const request = (this.#base.protocol === "https:" ? httpsRequest : httpRequest)({
        method, headers,
        hostname: this.#base.hostname,
        port: this.#base.port || undefined,
        path: queryText ? `${path}?${queryText}` : path,
        timeout: 120_000,
      }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) read(response).then(resolve, reject);
        else {
          readText(response).then((text) =>
            reject(new S3StatusError(status, `${method} ${key ?? "(list)"} answered ${status} ${xmlField(text, "Code")}`.trim())), reject);
        }
      });
      request.on("timeout", () => request.destroy(new Error(`${method} ${key ?? "(list)"} timed out`)));
      request.on("error", reject);
      if (body) pipeline(createReadStream(body.path), request).catch(reject);
      else request.end();
    });
  }

  /** Every call here is safe to repeat, so network faults and 5xx/429 answers are retried. */
  async #call<T>(...args: [string, string | null, Record<string, string>, { path: string; bytes: number; sha256: string } | null, Record<string, string>, (response: IncomingMessage) => Promise<T>]): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#once(...args);
      } catch (error) {
        const final = error instanceof S3StatusError && error.status < 500 && error.status !== 429;
        if (final || attempt === ATTEMPTS) throw error;
        await new Promise((done) => setTimeout(done, 250 * 4 ** (attempt - 1)));
      }
    }
  }

  async putFile(key: string, path: string, headers: Record<string, string> = {}): Promise<void> {
    const { size } = await stat(path);
    if (size > S3_MAX_PUT_BYTES) throw new Error(`${key} is ${size} bytes; one upload holds at most ${S3_MAX_PUT_BYTES}.`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    await this.#call("PUT", key, {}, { path, bytes: size, sha256: hash.digest("hex") }, headers, async (response) => {
      await readText(response);
    });
  }

  /** Writes the object to `path` and returns its response headers. */
  async getFile(key: string, path: string): Promise<IncomingMessage["headers"]> {
    return this.#call("GET", key, {}, null, {}, async (response) => {
      let bytes = 0;
      response.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      await pipeline(response, createWriteStream(path, { mode: 0o600 }));
      const expected = response.headers["content-length"];
      if (expected !== undefined && Number(expected) !== bytes) throw new Error(`GET ${key} was cut short.`);
      return response.headers;
    });
  }

  async list(prefix = ""): Promise<S3Object[]> {
    const objects: S3Object[] = [];
    let token = "";
    do {
      const xml = await this.#call("GET", null, {
        "list-type": "2",
        prefix: this.#prefix + prefix,
        ...(token ? { "continuation-token": token } : {}),
      }, null, {}, readText);
      for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        objects.push({
          key: xmlField(entry!, "Key").slice(this.#prefix.length),
          size: Number(xmlField(entry!, "Size")),
          etag: xmlField(entry!, "ETag"),
          modifiedAt: xmlField(entry!, "LastModified"),
        });
      }
      token = xmlField(xml, "IsTruncated") === "true" ? xmlField(xml, "NextContinuationToken") : "";
    } while (token);
    return objects;
  }

  async delete(key: string): Promise<void> {
    await this.#call("DELETE", key, {}, null, {}, async (response) => {
      await readText(response);
    });
  }
}
