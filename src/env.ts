import { isValidEncryptionKey } from "./crypto.ts";

export interface Env {
  DB: D1Database;
  ADMIN_HUB: DurableObjectNamespace;
  CHAT_HUB: DurableObjectNamespace;
  ASSETS: { fetch(req: Request): Promise<Response> };
  LIVEKIT_URL: string;          // wss://<project>.livekit.cloud
  LIVEKIT_API_KEY: string;
  LIVEKIT_API_SECRET: string;
  ADMIN_TOKEN: string;          // one-time setup / recovery token
  JWT_SECRET: string;           // signs admin session tokens (32+ chars)
  ENCRYPTION_KEY: string;       // base64 of 32 random bytes; encrypts tokens and stream keys
  PBKDF2_ITERATIONS?: string;   // optional, default 20000 (see docs: free-plan CPU limit)
  // Optional integrations
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  S3_ENDPOINT?: string;         // e.g. https://<account>.r2.cloudflarestorage.com
  S3_BUCKET?: string;
  S3_REGION?: string;           // "auto" for R2
  S3_ACCESS_KEY?: string;
  S3_SECRET_KEY?: string;
}

/** Names of required secrets that are empty or too weak. */
export function missingConfig(env: Env): string[] {
  const out: string[] = [];
  for (const k of ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "ADMIN_TOKEN"] as const) {
    if (!env[k]) out.push(k);
  }
  if (!env.JWT_SECRET) out.push("JWT_SECRET");
  else if (env.JWT_SECRET.length < 32) out.push("JWT_SECRET (must be 32+ characters)");
  if (!env.ENCRYPTION_KEY) out.push("ENCRYPTION_KEY");
  else if (!isValidEncryptionKey(env.ENCRYPTION_KEY)) out.push("ENCRYPTION_KEY (must be base64 of 32 bytes: openssl rand -base64 32)");
  return out;
}
