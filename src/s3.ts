// Minimal AWS Signature V4 for S3-compatible storage (Cloudflare R2, Backblaze B2, Supabase, MinIO, AWS).
// Used for recordings, large video assets and presigned download/upload links.
import type { Env } from "./env.ts";

export interface S3Cfg { endpoint: string; bucket: string; region: string; accessKey: string; secretKey: string }

export function s3Config(env: Env): S3Cfg | null {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) return null;
  return { endpoint: env.S3_ENDPOINT.replace(/\/+$/, ""), bucket: env.S3_BUCKET, region: env.S3_REGION || "auto", accessKey: env.S3_ACCESS_KEY, secretKey: env.S3_SECRET_KEY };
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b instanceof Uint8Array ? b : b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha256Hex(data: string | BufferSource) { return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data)); }
async function hmac(key: string | BufferSource, data: string) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const encodePath = (p: string) => p.split("/").map(rfc3986).join("/");
const canonicalQuery = (q: Record<string, string>) =>
  Object.keys(q).sort().map((k) => `${rfc3986(k)}=${rfc3986(q[k]!)}`).join("&");
const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

async function signingKey(secret: string, date: string, region: string) {
  const k1 = await hmac("AWS4" + secret, date);
  const k2 = await hmac(k1, region);
  const k3 = await hmac(k2, "s3");
  return hmac(k3, "aws4_request");
}

export interface PresignInput {
  method: string; host: string; path: string; query?: Record<string, string>;
  accessKey: string; secretKey: string; region: string; expires: number; now?: Date;
}

/** Returns the full query string (including X-Amz-Signature) for a presigned URL. */
export async function presignQuery(i: PresignInput): Promise<string> {
  const now = i.now ?? new Date();
  const stamp = amzDate(now);
  const date = stamp.slice(0, 8);
  const scope = `${date}/${i.region}/s3/aws4_request`;
  const q: Record<string, string> = {
    ...(i.query ?? {}),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${i.accessKey}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(i.expires),
    "X-Amz-SignedHeaders": "host",
  };
  const cq = canonicalQuery(q);
  const canonical = [i.method, encodePath(i.path), cq, `host:${i.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(canonical)].join("\n");
  const sig = hex(await hmac(await signingKey(i.secretKey, date, i.region), toSign));
  return `${cq}&X-Amz-Signature=${sig}`;
}

const parts = (cfg: S3Cfg, key: string) => {
  const u = new URL(cfg.endpoint);
  return { host: u.host, base: `${u.protocol}//${u.host}`, path: `/${cfg.bucket}/${key}` };
};

export async function presignUrl(cfg: S3Cfg, method: "GET" | "PUT", key: string, expires: number, query: Record<string, string> = {}, now?: Date): Promise<string> {
  const p = parts(cfg, key);
  const qs = await presignQuery({ method, host: p.host, path: p.path, query, accessKey: cfg.accessKey, secretKey: cfg.secretKey, region: cfg.region, expires, now });
  return `${p.base}${encodePath(p.path)}?${qs}`;
}

/** Header-signed S3 request (multipart control calls, delete). */
export async function s3Request(
  cfg: S3Cfg, method: string, key: string,
  opts: { query?: Record<string, string>; body?: string; now?: Date } = {},
): Promise<Response> {
  const p = parts(cfg, key);
  const now = opts.now ?? new Date();
  const stamp = amzDate(now);
  const date = stamp.slice(0, 8);
  const scope = `${date}/${cfg.region}/s3/aws4_request`;
  const payloadHash = await sha256Hex(opts.body ?? "");
  const cq = canonicalQuery(opts.query ?? {});
  const headers = `host:${p.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${stamp}\n`;
  const signed = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [method, encodePath(p.path), cq, headers, signed, payloadHash].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(canonical)].join("\n");
  const sig = hex(await hmac(await signingKey(cfg.secretKey, date, cfg.region), toSign));
  const url = `${p.base}${encodePath(p.path)}${cq ? "?" + cq : ""}`;
  return fetch(url, {
    method,
    headers: {
      "x-amz-date": stamp,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${sig}`,
      ...(opts.body !== undefined ? { "Content-Type": "application/xml" } : {}),
    },
    body: opts.body,
  });
}

export async function createMultipart(cfg: S3Cfg, key: string, contentType: string): Promise<string> {
  const res = await s3Request(cfg, "POST", key, { query: { uploads: "" } });
  const text = await res.text();
  const id = /<UploadId>([^<]+)<\/UploadId>/.exec(text)?.[1];
  if (!res.ok || !id) throw new Error(`Storage refused the upload (${res.status}): ${text.slice(0, 200)}`);
  void contentType;
  return id;
}

export async function listParts(cfg: S3Cfg, key: string, uploadId: string): Promise<{ partNumber: number; etag: string }[]> {
  const res = await s3Request(cfg, "GET", key, { query: { uploadId } });
  const text = await res.text();
  if (!res.ok) throw new Error(`Storage could not list parts (${res.status})`);
  const out: { partNumber: number; etag: string }[] = [];
  for (const m of text.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const n = /<PartNumber>(\d+)<\/PartNumber>/.exec(m[1]!)?.[1];
    const e = /<ETag>([^<]+)<\/ETag>/.exec(m[1]!)?.[1];
    if (n && e) out.push({ partNumber: Number(n), etag: e.replace(/&quot;/g, '"') });
  }
  return out;
}

export async function completeMultipart(cfg: S3Cfg, key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  const xml = `<CompleteMultipartUpload>${parts
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag.replace(/"/g, "&quot;")}</ETag></Part>`)
    .join("")}</CompleteMultipartUpload>`;
  const res = await s3Request(cfg, "POST", key, { query: { uploadId }, body: xml });
  const text = await res.text();
  if (!res.ok || /<Error>/.test(text)) throw new Error(`Storage could not finish the upload (${res.status}): ${text.slice(0, 200)}`);
}

export async function deleteObject(cfg: S3Cfg, key: string): Promise<void> {
  await s3Request(cfg, "DELETE", key).catch(() => undefined);
}
