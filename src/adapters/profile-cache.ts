import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { currentProfileRun, holdChannelProfileLock, isProfileInUseByEdge, profileKey } from "./profile-lock.js";

export const PROFILE_SIZE_LIMIT_BYTES = 700 * 1024 * 1024;

/*
 * Folders the browser fills again by itself. What keeps an account signed in lives elsewhere and is never
 * on these lists: cookies, local storage, IndexedDB, sessions, preferences and saved logins.
 */
const SHARED_FOLDERS = [
  "GrShaderCache",
  "ShaderCache",
  "GraphiteDawnCache",
  "SODA",
  "SODALanguagePacks",
  "OptGuideOnDeviceModel",
  "OptGuideOnDeviceClassifierModel",
  "optimization_guide_model_store",
  "component_crx_cache",
  "screen_ai",
  "OnDeviceHeadSuggestModel",
];
const PAGE_FOLDERS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Service Worker/CacheStorage",
];

/** Size of everything below a folder. Links are not followed. */
async function folderSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await folderSize(path);
    else if (entry.isFile()) total += (await lstat(path).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

/** A real folder inside the profile: no step of the way may be a link that leads out of it. */
async function isRealFolder(profileDir: string, relative: string): Promise<boolean> {
  let path = profileDir;
  for (const part of relative.split("/")) {
    path = join(path, part);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory()) return false;
  }
  return true;
}

/**
 * Deletes the caches of a profile that has grown past the limit. Does nothing while the profile is in use.
 */
export async function trimProfileCaches(
  profileDir: string,
  { limitBytes = PROFILE_SIZE_LIMIT_BYTES }: { limitBytes?: number } = {},
): Promise<{ trimmed: boolean; removed: string[] }> {
  const nothing = { trimmed: false, removed: [] as string[] };
  // Called by the run that holds the profile, after it closed its browser. Anyone else has to get it first.
  const isOwnRun = currentProfileRun()?.key === profileKey(profileDir);
  const release = isOwnRun ? undefined : holdChannelProfileLock(profileDir);
  if (!isOwnRun && !release) return nothing;
  try {
    // The size first: asking the system who uses the profile takes a while, and most profiles are small enough.
    if ((await folderSize(profileDir)) <= limitBytes) return nothing;
    if (await isProfileInUseByEdge(profileDir)) return nothing;

    const profiles = (await readdir(profileDir, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory() && /^(Default|Guest Profile|Profile \d+)$/.test(entry.name))
      .map(entry => entry.name);
    const candidates = [
      ...SHARED_FOLDERS,
      ...PAGE_FOLDERS,
      ...profiles.flatMap(profile => PAGE_FOLDERS.map(folder => `${profile}/${folder}`)),
    ];
    const removed: string[] = [];
    for (const relative of new Set(candidates)) {
      if (!(await isRealFolder(profileDir, relative))) continue;
      // A file the system still holds is left for the next time.
      await rm(join(profileDir, relative), { recursive: true, force: true }).then(
        () => removed.push(relative),
        () => undefined,
      );
    }
    return { trimmed: removed.length > 0, removed };
  } finally {
    release?.();
  }
}
