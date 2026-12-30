import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";

export type Encoding = "br" | "gzip";

/** Smaller answers are not worth the time it takes to compress them. */
export const MIN_COMPRESS_BYTES = 1024;

const brotli = promisify(brotliCompress);
const zip = promisify(gzip);

/** Picks what the client accepts, brotli before gzip. */
export function pickEncoding(header: string | string[] | undefined): Encoding | undefined {
  const accepted = new Map<string, number>();
  for (const part of String(header ?? "").split(",")) {
    const [name, ...params] = part.split(";").map(item => item.trim().toLowerCase());
    if (!name) continue;
    const q = params.find(item => item.startsWith("q="));
    accepted.set(name, q ? Number(q.slice(2)) : 1);
  }
  const allows = (name: string) => (accepted.get(name) ?? accepted.get("*") ?? 0) > 0;
  return allows("br") ? "br" : allows("gzip") ? "gzip" : undefined;
}

export function compress(body: Buffer, encoding: Encoding, quality = 5): Promise<Buffer> {
  return encoding === "br"
    ? brotli(body, { params: { [zlib.BROTLI_PARAM_QUALITY]: quality, [zlib.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : zip(body);
}

/** Answers that are being compressed, so that nothing else answers the same request meanwhile. */
const answering = new WeakSet<ServerResponse>();

/**
 * Sends a text answer, compressed when it is large and the client accepts that. Compressing runs off
 * the main thread, so a large answer does not stall the scheduler.
 */
export function sendBody(res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string | Buffer): void {
  if (res.headersSent || res.destroyed || answering.has(res)) return;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const large = data.length > MIN_COMPRESS_BYTES;
  const vary: OutgoingHttpHeaders = large ? { Vary: "Accept-Encoding" } : {};
  const finish = (payload: Buffer, extra: OutgoingHttpHeaders) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { ...headers, ...vary, ...extra, "Content-Length": payload.length });
    res.end(res.req.method === "HEAD" ? undefined : payload);
  };

  const encoding = large ? pickEncoding(res.req.headers["accept-encoding"]) : undefined;
  if (!encoding) {
    finish(data, {});
    return;
  }
  answering.add(res);
  compress(data, encoding)
    .then(
      packed => finish(packed, { "Content-Encoding": encoding }),
      () => finish(data, {}),
    )
    .catch(() => res.destroy());
}

/** Whether `If-None-Match` names this tag. Weak and strong tags count as the same here. */
export function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return String(header ?? "")
    .split(",")
    .some(tag => tag.trim() === "*" || bare(tag) === bare(etag));
}
