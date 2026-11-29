import type { Ctx } from "./http.ts";
import { ApiError, json, readJson } from "./http.ts";
import type { Env } from "./env.ts";
import { rememberOrigin } from "./kv.ts";
import { b64urlDecode, b64urlEncode, hs256Sign, hs256Verify, safeEqual, safeEqualBytes } from "./jwt.ts";

const enc = new TextEncoder();
export const SESSION_SECONDS = 30 * 24 * 3600;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

interface AdminRow {
  password_hash: string;
  token_version: number;
}

function iterationsFor(env: Env): number {
  const n = Number(env.PBKDF2_ITERATIONS);
  return Number.isInteger(n) && n >= 10_000 && n <= 600_000 ? n : 20_000;
}

async function pbkdf2(password: string, salt: BufferSource, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string, iterations: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${b64urlEncode(salt)}$${b64urlEncode(bits)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, it, salt, hash] = stored.split("$");
  const iterations = Number(it);
  if (scheme !== "pbkdf2-sha256" || !salt || !hash || !Number.isInteger(iterations) || iterations < 1000 || iterations > 1_000_000) return false;
  return safeEqualBytes(await pbkdf2(password, b64urlDecode(salt), iterations), b64urlDecode(hash));
}

async function loadAdmin(env: Env): Promise<AdminRow | null> {
  return env.DB.prepare("SELECT password_hash, token_version FROM admin WHERE id = 1").first<AdminRow>();
}

async function issueToken(env: Env, tokenVersion: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return hs256Sign(env.JWT_SECRET, { sub: "admin", role: "admin", tv: tokenVersion, iat: now, exp: now + SESSION_SECONDS });
}

function validPassword(p: unknown): string {
  if (typeof p !== "string" || p.length < 12 || p.length > 200) throw new ApiError(400, "Password must be 12 to 200 characters");
  return p;
}

/** Throws 401 unless the request carries a valid admin session token. */
export async function requireAdmin(env: Env, req: Request, allowQueryToken: boolean): Promise<void> {
  let token = "";
  const h = req.headers.get("Authorization") ?? "";
  if (h.startsWith("Bearer ")) token = h.slice(7);
  else if (allowQueryToken) token = new URL(req.url).searchParams.get("token") ?? "";
  if (!token) throw new ApiError(401, "Missing admin token. Log in with POST /api/auth/login");
  const payload = await hs256Verify(env.JWT_SECRET, token);
  if (!payload || payload.role !== "admin") throw new ApiError(401, "Invalid or expired token. Log in again");
  const admin = await loadAdmin(env);
  if (!admin) throw new ApiError(401, "Admin is not set up yet");
  if (payload.tv !== admin.token_version) throw new ApiError(401, "Session was revoked. Log in again");
}

/** First-time setup: Authorization: Bearer <ADMIN_TOKEN>, body {password}. Works once. */
export async function setup(c: Ctx): Promise<Response> {
  const h = c.req.headers.get("Authorization") ?? "";
  if (!h.startsWith("Bearer ") || !safeEqual(h.slice(7), c.env.ADMIN_TOKEN)) throw new ApiError(401, "Wrong setup token (ADMIN_TOKEN)");
  const body = await readJson(c.req);
  const password = validPassword(body.password);
  if (await loadAdmin(c.env)) throw new ApiError(409, "Admin is already set up. Use POST /api/auth/login");
  const now = Date.now();
  try {
    await c.env.DB.prepare("INSERT INTO admin (id, password_hash, token_version, created_at, updated_at) VALUES (1, ?, 1, ?, ?)")
      .bind(await hashPassword(password, iterationsFor(c.env)), now, now)
      .run();
  } catch {
    throw new ApiError(409, "Admin is already set up. Use POST /api/auth/login");
  }
  await rememberOrigin(c.env, c.url.origin);
  return json({ ok: true, token: await issueToken(c.env, 1), expiresInSeconds: SESSION_SECONDS });
}

export async function login(c: Ctx): Promise<Response> {
  const body = await readJson(c.req);
  const ip = c.req.headers.get("CF-Connecting-IP") ?? "unknown";
  const now = Date.now();
  const recent = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ts > ?")
    .bind(ip, now - FAILURE_WINDOW_MS)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_FAILURES) {
    throw new ApiError(429, "Too many failed logins. Try again in 15 minutes.", undefined, { "Retry-After": "900" });
  }
  const admin = await loadAdmin(c.env);
  if (!admin) throw new ApiError(409, "Admin is not set up yet. Call POST /api/auth/setup first");
  const password = typeof body.password === "string" ? body.password : "";
  if (!password || !(await verifyPassword(password, admin.password_hash))) {
    await c.env.DB.prepare("INSERT INTO login_attempts (ip, ts) VALUES (?, ?)").bind(ip, now).run();
    await c.env.DB.prepare("DELETE FROM login_attempts WHERE ts < ?").bind(now - 24 * 3600 * 1000).run();
    throw new ApiError(401, "Wrong password");
  }
  await c.env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  await rememberOrigin(c.env, c.url.origin);
  return json({ ok: true, token: await issueToken(c.env, admin.token_version), expiresInSeconds: SESSION_SECONDS });
}

export async function me(): Promise<Response> {
  return json({ ok: true, role: "admin" });
}

/** Changes the password and signs out every other device (token_version + 1). */
export async function changePassword(c: Ctx): Promise<Response> {
  const body = await readJson(c.req);
  const admin = await loadAdmin(c.env);
  if (!admin) throw new ApiError(409, "Admin is not set up yet");
  if (typeof body.currentPassword !== "string" || !(await verifyPassword(body.currentPassword, admin.password_hash))) {
    throw new ApiError(401, "Current password is wrong");
  }
  const next = validPassword(body.newPassword);
  const version = admin.token_version + 1;
  await c.env.DB.prepare("UPDATE admin SET password_hash = ?, token_version = ?, updated_at = ? WHERE id = 1")
    .bind(await hashPassword(next, iterationsFor(c.env)), version, Date.now())
    .run();
  return json({ ok: true, token: await issueToken(c.env, version), expiresInSeconds: SESSION_SECONDS });
}
