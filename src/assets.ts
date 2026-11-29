import type { Ctx } from "./http.ts";
import { ApiError, json, newId, readJson } from "./http.ts";
import type { Env } from "./env.ts";
import { completeMultipart, createMultipart, deleteObject, listParts, presignUrl, s3Config } from "./s3.ts";

export const MAX_IMAGE_BYTES = 700_000;
const IMAGE_KINDS = ["watermark", "pfp", "thumbnail", "background"] as const;
const VIDEO_KINDS = ["intro", "outro", "video"] as const;
const PART_SIZE = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;

const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  "image/png": (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8,
  "image/webp": (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45,
};

export function decodeBase64(b64: string) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseImageDataUrl(dataUrl: unknown): { contentType: string; b64: string; bytes: number } {
  if (typeof dataUrl !== "string") throw new ApiError(400, "imageDataUrl must be a data:image/... base64 string");
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) throw new ApiError(400, "Image must be a PNG, JPEG or WebP data URL");
  const b64 = m[2]!;
  const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES) throw new ApiError(413, `Image is too large (max ${Math.round(MAX_IMAGE_BYTES / 1000)} KB). Resize it before uploading`);
  if (!MAGIC[m[1]!]!(decodeBase64(b64.slice(0, 16).padEnd(Math.ceil(16 / 4) * 4, "=")))) throw new ApiError(400, "File content does not match its image type");
  return { contentType: m[1]!, b64, bytes };
}

export async function storeImage(env: Env, dataUrl: unknown): Promise<string> {
  const img = parseImageDataUrl(dataUrl);
  const id = newId();
  await env.DB.prepare("INSERT INTO blobs (id, content_type, data, size, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, img.contentType, img.b64, img.bytes, Date.now()).run();
  return id;
}

export const blobUrl = (origin: string, id: string) => `${origin}/api/blob/${id}`;

/** Public: the Overlay Page (headless Chrome) and guests load images from here. IDs are unguessable. */
export async function getBlob(c: Ctx): Promise<Response> {
  const row = await c.env.DB.prepare("SELECT content_type, data FROM blobs WHERE id = ?").bind(c.params.id!).first<{ content_type: string; data: string }>();
  if (!row) throw new ApiError(404, "Image not found");
  return new Response(decodeBase64(row.data), {
    headers: { "Content-Type": row.content_type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
  });
}

export async function blobBytes(env: Env, id: string) {
  const row = await env.DB.prepare("SELECT content_type, data FROM blobs WHERE id = ?").bind(id).first<{ content_type: string; data: string }>();
  return row ? { contentType: row.content_type, bytes: decodeBase64(row.data) } : null;
}

interface AssetRow { id: string; kind: string; path: string; duration: number | null; created_at: number; name: string; size: number | null; status: string; upload_id: string | null }

export async function assetUrl(env: Env, row: AssetRow, origin: string): Promise<string | null> {
  if (row.status !== "ready") return null;
  if (row.path.startsWith("blob:")) return blobUrl(origin, row.path.slice(5));
  const cfg = s3Config(env);
  return cfg && row.path.startsWith("s3:") ? presignUrl(cfg, "GET", row.path.slice(3), 12 * 3600) : null;
}

const toAsset = async (env: Env, r: AssetRow, origin: string) => ({
  id: r.id, kind: r.kind, name: r.name, size: r.size, durationMs: r.duration, status: r.status, createdAt: r.created_at, url: await assetUrl(env, r, origin),
});

export async function loadAsset(env: Env, id: string): Promise<AssetRow> {
  const r = await env.DB.prepare("SELECT * FROM assets WHERE id = ?").bind(id).first<AssetRow>();
  if (!r) throw new ApiError(404, "Asset not found");
  return r;
}

export async function createImageAsset(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  if (!(IMAGE_KINDS as readonly string[]).includes(b.kind)) {
    throw new ApiError(400, `kind must be one of: ${IMAGE_KINDS.join(", ")}. Videos use POST /api/assets/video/init`);
  }
  const blobId = await storeImage(c.env, b.imageDataUrl);
  const id = newId();
  const name = typeof b.name === "string" ? b.name.slice(0, 100) : "";
  await c.env.DB.prepare("INSERT INTO assets (id, kind, path, duration, created_at, name, size, status) VALUES (?, ?, ?, NULL, ?, ?, NULL, 'ready')")
    .bind(id, b.kind, `blob:${blobId}`, Date.now(), name).run();
  return json({ ok: true, asset: await toAsset(c.env, await loadAsset(c.env, id), c.url.origin) }, 201);
}

function needStorage(env: Env) {
  const cfg = s3Config(env);
  if (!cfg) throw new ApiError(501, "Video storage is not configured. Set the S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY secrets (Cloudflare R2, Backblaze B2 or any S3-compatible bucket)");
  return cfg;
}

export async function videoInit(c: Ctx): Promise<Response> {
  const cfg = needStorage(c.env);
  const b = await readJson(c.req);
  if (!(VIDEO_KINDS as readonly string[]).includes(b.kind)) throw new ApiError(400, `kind must be one of: ${VIDEO_KINDS.join(", ")}`);
  if (!Number.isInteger(b.size) || b.size < 1 || b.size > MAX_VIDEO_BYTES) throw new ApiError(400, "size must be the file size in bytes (up to 2 GB)");
  const id = newId();
  const key = `assets/${id}`;
  let uploadId: string;
  try { uploadId = await createMultipart(cfg, key, typeof b.contentType === "string" ? b.contentType : "video/mp4"); }
  catch (e) { throw new ApiError(502, e instanceof Error ? e.message : String(e)); }
  await c.env.DB.prepare("INSERT INTO assets (id, kind, path, duration, created_at, name, size, status, upload_id) VALUES (?, ?, ?, NULL, ?, ?, ?, 'uploading', ?)")
    .bind(id, b.kind, `s3:${key}`, Date.now(), typeof b.name === "string" ? b.name.slice(0, 100) : "", b.size, uploadId).run();
  return json({ ok: true, assetId: id, partSize: PART_SIZE, partCount: Math.ceil(b.size / PART_SIZE) }, 201);
}

/** Resume point + the next few presigned part URLs (done in small batches to stay within free CPU limits). */
export async function videoUploadStatus(c: Ctx): Promise<Response> {
  const cfg = needStorage(c.env);
  const a = await loadAsset(c.env, c.params.id!);
  if (a.status !== "uploading" || !a.upload_id || !a.size) throw new ApiError(409, "This asset is not being uploaded");
  const key = a.path.slice(3);
  const uploaded = await listParts(cfg, key, a.upload_id).catch((e) => { throw new ApiError(502, e.message); });
  const have = new Set(uploaded.map((p) => p.partNumber));
  const partCount = Math.ceil(a.size / PART_SIZE);
  const urls: { partNumber: number; url: string }[] = [];
  for (let n = 1; n <= partCount && urls.length < 4; n++) {
    if (!have.has(n)) urls.push({ partNumber: n, url: await presignUrl(cfg, "PUT", key, 6 * 3600, { partNumber: String(n), uploadId: a.upload_id }) });
  }
  return json({ ok: true, partSize: PART_SIZE, partCount, uploadedParts: uploaded.length, urls });
}

export async function videoComplete(c: Ctx): Promise<Response> {
  const cfg = needStorage(c.env);
  const a = await loadAsset(c.env, c.params.id!);
  if (a.status !== "uploading" || !a.upload_id || !a.size) throw new ApiError(409, "This asset is not being uploaded");
  const b = await readJson(c.req, true);
  const key = a.path.slice(3);
  const parts = await listParts(cfg, key, a.upload_id).catch((e) => { throw new ApiError(502, e.message); });
  const need = Math.ceil(a.size / PART_SIZE);
  if (parts.length !== need) throw new ApiError(409, `Upload incomplete: ${parts.length} of ${need} parts received`);
  await completeMultipart(cfg, key, a.upload_id, parts).catch((e) => { throw new ApiError(502, e.message); });
  const duration = Number.isFinite(b.durationMs) && b.durationMs > 0 ? Math.round(b.durationMs) : null;
  await c.env.DB.prepare("UPDATE assets SET status = 'ready', upload_id = NULL, duration = ? WHERE id = ?").bind(duration, a.id).run();
  return json({ ok: true, asset: await toAsset(c.env, await loadAsset(c.env, a.id), c.url.origin) });
}

export async function listAssets(c: Ctx): Promise<Response> {
  const kind = c.url.searchParams.get("kind");
  const stmt = kind
    ? c.env.DB.prepare("SELECT * FROM assets WHERE kind = ? ORDER BY created_at DESC LIMIT 60").bind(kind)
    : c.env.DB.prepare("SELECT * FROM assets ORDER BY created_at DESC LIMIT 60");
  const { results } = await stmt.all<AssetRow>();
  return json({ ok: true, assets: await Promise.all(results.map((r) => toAsset(c.env, r, c.url.origin))) });
}

export async function deleteAsset(c: Ctx): Promise<Response> {
  const a = await loadAsset(c.env, c.params.id!);
  if (a.path.startsWith("blob:")) await c.env.DB.prepare("DELETE FROM blobs WHERE id = ?").bind(a.path.slice(5)).run();
  else if (a.path.startsWith("s3:")) { const cfg = s3Config(c.env); if (cfg) await deleteObject(cfg, a.path.slice(3)); }
  await c.env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(a.id).run();
  return json({ ok: true });
}
