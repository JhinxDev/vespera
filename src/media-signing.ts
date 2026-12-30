import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isMediaFile } from "./http/post-rules.js";

export interface SignedMediaPayload {
  /** Absolute file path on disk */
  p: string;
  /** Expiration epoch timestamp in milliseconds */
  exp: number;
}

function signPayload(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = resolve(candidatePath);
  const normRoot = resolve(rootPath);
  const rel = relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Create a short-lived HMAC-SHA256 signed token authorizing public GET/HEAD
 * access to one local media file (used by Meta's Instagram Reels and Threads APIs).
 */
export function createSignedMediaToken(
  filePath: string,
  secret: string,
  ttlSeconds = 2700,
): string {
  if (!secret || secret.length < 16) {
    throw new Error("Media signing secret is missing or too short.");
  }
  const absPath = resolve(filePath);
  const payload: SignedMediaPayload = {
    p: absPath,
    exp: Date.now() + Math.max(60, ttlSeconds) * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded, secret);
  return `${encoded}.${sig}`;
}

/**
 * Validate a signed media token against secret, expiration, and allowed root directories.
 * Blocks signature tampering, expired tokens, path traversal, and non-file targets.
 */
export function verifySignedMediaToken(
  token: string,
  secret: string,
  allowedRoots: string[],
  nowMs = Date.now(),
): { ok: true; filePath: string } | { ok: false; statusCode: number; error: string } {
  if (!token || !token.includes(".")) {
    return { ok: false, statusCode: 403, error: "Malformed media token." };
  }
  if (!secret || secret.length < 16) {
    return { ok: false, statusCode: 500, error: "Server media signing secret is not configured." };
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, statusCode: 403, error: "Malformed media token." };
  }
  const [encoded, providedSig] = parts;
  const expectedSig = signPayload(encoded, secret);

  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, statusCode: 403, error: "Invalid media token signature." };
  }

  let parsed: SignedMediaPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SignedMediaPayload;
  } catch {
    return { ok: false, statusCode: 403, error: "Corrupted media token payload." };
  }

  if (!parsed || typeof parsed.p !== "string" || typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp)) {
    return { ok: false, statusCode: 403, error: "Invalid media token payload." };
  }
  if (parsed.exp <= nowMs) {
    return { ok: false, statusCode: 403, error: "Media token has expired." };
  }

  const candidate = resolve(parsed.p);
  const roots = allowedRoots.map(r => resolve(r)).filter(Boolean);
  const insideConfiguredRoot = roots.some(root => isPathInsideRoot(candidate, root));
  if (!insideConfiguredRoot) {
    return { ok: false, statusCode: 403, error: "Media path is outside allowed roots." };
  }

  if (!existsSync(candidate)) {
    return { ok: false, statusCode: 404, error: "Signed media file no longer exists." };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return { ok: false, statusCode: 404, error: "Signed media file could not be resolved." };
  }

  const insideRealRoot = roots.some(root => {
    try {
      return isPathInsideRoot(realTarget, realpathSync(root));
    } catch {
      return isPathInsideRoot(realTarget, root);
    }
  });
  if (!insideRealRoot) {
    return { ok: false, statusCode: 403, error: "Resolved media path escapes allowed roots." };
  }

  const st = statSync(realTarget);
  if (!st.isFile()) {
    return { ok: false, statusCode: 404, error: "Signed media target is not a regular file." };
  }
  // These links are open to the internet, so they never hand out anything but media.
  if (!isMediaFile(realTarget, "video") && !isMediaFile(realTarget, "image")) {
    return { ok: false, statusCode: 403, error: "Only videos and pictures are served here." };
  }

  return { ok: true, filePath: realTarget };
}

export function buildPublicMediaUrl(
  baseUrl: string,
  filePath: string,
  secret: string,
  ttlSeconds = 2700,
): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const token = createSignedMediaToken(filePath, secret, ttlSeconds);
  return `${cleanBase}/api/public-media/${token}`;
}
