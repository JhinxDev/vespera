import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { SharpConstructor } from "sharp";

/** The sizes the web app shows covers in. A free choice would fill the disk with copies. */
export const THUMB_WIDTHS = [96, 192, 480];

export type ThumbFormat = "webp" | "jpeg";

export interface Thumbnail {
  etag: string;
  /** Makes the small copy, or finds it. Undefined when that does not work, so the original goes out. */
  file: () => Promise<string | undefined>;
}

export interface ThumbnailOptions {
  maxBytes?: number;
  /** Replaced by tests. */
  loadSharp?: () => Promise<SharpConstructor | undefined>;
}

const MAX_PARALLEL = 2;

async function loadRealSharp(): Promise<SharpConstructor> {
  const sharp = (await import("sharp")).default;
  // The copies are kept on disk, so a second cache in memory only holds the large originals open.
  sharp.cache(false);
  return sharp;
}

/** Small copies of the cover pictures, kept on disk. The oldest go once they take too much room. */
export function createThumbnailCache(dir: string, options: ThumbnailOptions = {}) {
  const maxBytes = options.maxBytes ?? 100 * 1024 * 1024;
  const loadSharp = options.loadSharp ?? loadRealSharp;
  const making = new Map<string, Promise<string | undefined>>();
  const waiting: Array<() => void> = [];
  let active = 0;

  // Covers are 4K pictures. Many at once would take all the memory and processors.
  async function inTurn<T>(job: () => Promise<T>): Promise<T> {
    while (active >= MAX_PARALLEL) await new Promise<void>(resolve => waiting.push(resolve));
    active += 1;
    try {
      return await job();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  }

  async function prune(): Promise<void> {
    const files = [];
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile()) files.push({ path, size: info.size, used: info.mtimeMs });
    }
    let total = files.reduce((sum, file) => sum + file.size, 0);
    if (total <= maxBytes) return;
    // Makes some room to spare, so that not every new picture starts this again.
    for (const file of files.sort((a, b) => a.used - b.used)) {
      if (total <= maxBytes * 0.8) break;
      await rm(file.path, { force: true });
      total -= file.size;
    }
  }

  async function resize(source: string, target: string, width: number, format: ThumbFormat): Promise<string | undefined> {
    const partial = `${target}.${randomUUID()}.tmp`;
    try {
      const sharp = await loadSharp();
      if (!sharp) return undefined;
      await mkdir(dir, { recursive: true });
      const image = sharp(source).rotate().resize({ width, withoutEnlargement: true });
      await (format === "webp" ? image.webp({ quality: 78 }) : image.jpeg({ quality: 80 })).toFile(partial);
      await rename(partial, target);
      await prune().catch(() => {});
      return target;
    } catch (error) {
      console.warn(`[thumbnails] could not resize ${source}: ${error instanceof Error ? error.message : String(error)}`);
      await rm(partial, { force: true }).catch(() => {});
      return undefined;
    }
  }

  /** `source` is a picture that exists. A changed picture gets a new tag and a new copy. */
  return function thumbnail(
    source: string,
    version: { size: number; mtimeMs: number },
    width: number,
    format: ThumbFormat,
  ): Thumbnail {
    const key = createHash("sha1")
      .update([source, version.mtimeMs, version.size, width, format].join("\n"))
      .digest("hex");
    const target = join(dir, `${key}.${format === "webp" ? "webp" : "jpg"}`);
    return {
      etag: `W/"${key}"`,
      file: async () => {
        const now = new Date();
        // Marks it as used, so it is pruned last.
        const cached = await utimes(target, now, now).then(
          () => true,
          () => false,
        );
        if (cached) return target;
        let pending = making.get(key);
        if (!pending) {
          pending = inTurn(() => resize(source, target, width, format)).finally(() => making.delete(key));
          making.set(key, pending);
        }
        return pending;
      },
    };
  };
}
