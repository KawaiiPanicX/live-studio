import type { Env } from "./env.ts";

export async function rememberOrigin(env: Env, origin: string): Promise<void> {
  await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(origin).run();
}

export async function recallOrigin(env: Env): Promise<string | null> {
  const r = await env.DB.prepare("SELECT value FROM kv WHERE key = 'origin'").first<{ value: string }>();
  return r?.value ?? null;
}
