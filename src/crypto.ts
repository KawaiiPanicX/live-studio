// AES-256-GCM for tokens and stream keys at rest. Key: ENCRYPTION_KEY = base64 of 32 random bytes.
import { b64urlDecode, b64urlEncode } from "./jwt.ts";

function rawKey(keyB64: string) {
  const bin = atob(keyB64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isValidEncryptionKey(keyB64: string | undefined): boolean {
  try { return !!keyB64 && rawKey(keyB64).length === 32; } catch { return false; }
}

async function aesKey(keyB64: string, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey("raw", rawKey(keyB64), "AES-GCM", false, [usage]);
}

export async function encryptString(keyB64: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(keyB64, "encrypt"), new TextEncoder().encode(plain));
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function decryptString(keyB64: string, blob: string): Promise<string> {
  const [v, iv, ct] = blob.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("Unsupported ciphertext format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(iv) }, await aesKey(keyB64, "decrypt"), b64urlDecode(ct));
  return new TextDecoder().decode(pt);
}
