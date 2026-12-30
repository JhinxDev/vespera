import { createHash } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { finished } from "node:stream/promises";

export type Received =
  | { ok: true; bytes: number; sha256: string }
  | { ok: false; reason: "too_large" | "empty" | "aborted" };

/**
 * Writes an upload into `destPath`. Nothing stays behind when it is too large, empty, broken off or
 * cannot be written. `tooLarge` answers right away, and the rest of the upload is thrown away.
 */
export async function receiveFile(
  req: IncomingMessage,
  destPath: string,
  maxBytes: number,
  tooLarge: () => void,
): Promise<Received> {
  const out = createWriteStream(destPath);
  const closed = new Promise<void>(resolve => out.once("close", () => resolve()));
  // Without a listener from the start, an error before the first pause would stop the server.
  let failure: Error | undefined;
  out.on("error", error => (failure = error));
  // Waits for the file to be closed. Removing it earlier can lose against the stream opening it.
  const discard = async () => {
    out.destroy();
    await closed;
    rmSync(destPath, { force: true });
  };

  const hash = createHash("sha256");
  let bytes = 0;
  try {
    // Leaving the loop must not cut the connection, or nobody hears why.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        tooLarge();
        await discard();
        req.resume();
        return { ok: false, reason: "too_large" };
      }
      hash.update(buffer);
      if (failure) throw failure;
      if (!out.write(buffer)) {
        await new Promise<void>(resolve => {
          const done = () => {
            out.off("drain", done);
            out.off("close", done);
            resolve();
          };
          out.once("drain", done);
          out.once("close", done);
          if (out.closed) done();
        });
      }
    }
    if (!req.complete) throw new Error("aborted");
    const written = finished(out);
    out.end();
    await written;
    await closed;
  } catch (error) {
    await discard();
    req.resume();
    if (!failure && !req.complete) return { ok: false, reason: "aborted" };
    throw failure ?? error;
  }

  if (bytes === 0) {
    rmSync(destPath, { force: true });
    return { ok: false, reason: "empty" };
  }
  return { ok: true, bytes, sha256: hash.digest("hex") };
}
