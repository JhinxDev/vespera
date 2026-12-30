import { open, type FileHandle } from "node:fs/promises";
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

export interface FilePlan {
  status: number;
  headers: OutgoingHttpHeaders;
  /** The bytes to send. Without it the whole file goes out. */
  range?: { start: number; end: number };
  /** Only the headers, for example for a range that does not exist or a copy the client has already. */
  noBody?: boolean;
}

export function sendText(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

/**
 * Sends a file without ever taking the server down: a file that cannot be read gets an error answer,
 * and a client that goes away gets the file closed.
 */
export async function sendFile(
  res: ServerResponse,
  filePath: string,
  plan: (file: { size: number; mtimeMs: number }) => FilePlan,
  missing = "File not found",
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) {
      sendText(res, 404, missing);
      return;
    }
    const { status, headers, range, noBody } = plan({ size: stat.size, mtimeMs: stat.mtimeMs });
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { "X-Content-Type-Options": "nosniff", ...headers });
    if (noBody || res.req.method === "HEAD" || stat.size === 0) {
      res.end();
      return;
    }
    const source = handle.createReadStream(range);
    // The stream closes the file from here on.
    handle = undefined;
    await pipeline(source, res);
  } catch (error) {
    // Nothing more can be said once the answer has started. Cutting it off tells the client.
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const code = (error as NodeJS.ErrnoException).code;
    const gone = code === "ENOENT" || code === "ENOTDIR";
    sendText(res, gone ? 404 : 500, gone ? missing : "Could not read the file");
  } finally {
    await handle?.close().catch(() => {});
  }
}
