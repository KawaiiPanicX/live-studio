import type { Env } from "./env.ts";
import { blobUrl, storeImage } from "./assets.ts";

/** Stores a small image and returns its public URL. */
export async function assetUrlForAvatar(env: Env, origin: string, dataUrl: unknown): Promise<string> {
  return blobUrl(origin, await storeImage(env, dataUrl));
}
