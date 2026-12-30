import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { compress, type Encoding, matchesEtag, MIN_COMPRESS_BYTES, pickEncoding } from "./compression.js";
import { sendFile, sendText } from "./send-file.js";
import { contentTypeOf } from "./post-rules.js";

/** Text formats shrink well. Images and fonts are compressed already. */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json"]);

/** Vite puts a hash of the content into these names, so a name never changes its content. */
const FOREVER = "public, max-age=31536000, immutable";

/** For every page: only Vespera itself may frame it, and no address leaks to other sites. */
export const HTML_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  "Referrer-Policy": "same-origin",
} as const;

interface Packed {
  stamp: string;
  body: Promise<Buffer>;
}

/** Serves the built web app from `rootDir`. Returns false for a request that is not for a file. */
export function createStaticFiles(rootDir: string) {
  const root = resolve(rootDir);
  const packed = new Map<string, Packed>();

  function isInside(file: string): boolean {
    const path = relative(root, file);
    return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  }

  const statFile = async (file: string) => {
    const info = await stat(file).catch(() => undefined);
    return info?.isFile() ? info : undefined;
  };

  /** Each file is compressed once, and again when a new build replaces it. */
  function pack(file: string, encoding: Encoding, stamp: string): Promise<Buffer> {
    const key = `${encoding}:${file}`;
    let entry = packed.get(key);
    if (entry?.stamp !== stamp) {
      entry = { stamp, body: readFile(file).then(data => compress(data, encoding, 9)) };
      packed.set(key, entry);
      entry.body.catch(() => packed.delete(key));
    }
    return entry.body;
  }

  return async function serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    if (pathname === "/api" || pathname.startsWith("/api/")) return false;

    const name = pathname.replace(/^\/+/, "") || "index.html";
    let file = resolve(root, name);
    if (name.includes("\0") || !isInside(file)) {
      sendText(res, 404, "Not found");
      return true;
    }

    let info = await statFile(file);
    let isAsset = relative(root, file).split(sep)[0] === "assets";
    if (!info) {
      // A missing script or picture must not turn into the app's page.
      if (isAsset || pathname.startsWith("/assets/") || extname(name)) {
        sendText(res, 404, "Not found");
        return true;
      }
      file = resolve(root, "index.html");
      info = await statFile(file);
      if (!info) return false;
      isAsset = false;
    }

    const ext = extname(file).toLowerCase();
    const etag = `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
    const compressible = COMPRESSIBLE.has(ext) && info.size > MIN_COMPRESS_BYTES;
    const headers: OutgoingHttpHeaders = {
      "Content-Type": contentTypeOf(file),
      "Cache-Control": isAsset ? FOREVER : "no-cache",
      "X-Content-Type-Options": "nosniff",
      ETag: etag,
      ...(compressible && { Vary: "Accept-Encoding" }),
      ...(ext === ".html" && HTML_HEADERS),
    };

    if (matchesEtag(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }

    const encoding = compressible ? pickEncoding(req.headers["accept-encoding"]) : undefined;
    if (encoding) {
      const body = await pack(file, encoding, etag).catch(() => undefined);
      if (body) {
        res.writeHead(200, { ...headers, "Content-Encoding": encoding, "Content-Length": body.length });
        res.end(req.method === "HEAD" ? undefined : body);
        return true;
      }
    }
    await sendFile(res, file, ({ size }) => ({ status: 200, headers: { ...headers, "Content-Length": size } }), "Not found");
    return true;
  };
}
