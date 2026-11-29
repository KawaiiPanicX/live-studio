import { decryptString, encryptString } from "./crypto.ts";
import type { Env } from "./env.ts";
import { ApiError, json, newId, readJson } from "./http.ts";
import type { Ctx } from "./http.ts";

export interface AccountRow {
  id: string; platform: "youtube" | "twitch" | "facebook" | "custom"; display_name: string; avatar_url: string | null; external_id: string | null;
  encrypted_access_token: string | null; encrypted_refresh_token: string | null; token_expiry: number | null; scopes: string | null; status: string; created_at: number; login: string | null;
}

const OFF = { title: false, description: false, thumbnail: false, visibility: false, schedule: false, category: false, tags: false, chat: false };
export const CAPABILITIES = {
  youtube: { title: true, description: true, thumbnail: true, visibility: true, schedule: true, category: true, tags: true, chat: true },
  twitch: { ...OFF, title: true, category: true, tags: true, chat: true },
  facebook: OFF,
  custom: OFF,
} as const;

export const accountJson = (a: AccountRow) => ({
  id: a.id, platform: a.platform, displayName: a.display_name, avatarUrl: a.avatar_url, status: a.status,
  needsReconnect: a.status !== "connected", capabilities: CAPABILITIES[a.platform], createdAt: a.created_at,
});

export async function loadAccount(env: Env, id: string): Promise<AccountRow> {
  const a = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();
  if (!a) throw new ApiError(404, "Account not found");
  return a;
}

export async function listAccounts(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare("SELECT * FROM accounts ORDER BY created_at ASC").all<AccountRow>();
  return json({
    ok: true, accounts: results.map(accountJson),
    available: { youtube: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET), twitch: !!(c.env.TWITCH_CLIENT_ID && c.env.TWITCH_CLIENT_SECRET) },
  });
}

/** Manual RTMP (also the fallback for Facebook, TikTok, Instagram, anything else). Stream keys are encrypted and never returned. */
export async function addCustomRtmp(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 60) throw new ApiError(400, "name must be 1 to 60 characters");
  if (typeof b.url !== "string" || !/^rtmps?:\/\/\S+$/.test(b.url) || b.url.length > 500) throw new ApiError(400, "url must start with rtmp:// or rtmps://");
  const key = b.key === undefined || b.key === null ? "" : b.key;
  if (typeof key !== "string" || key.length > 300) throw new ApiError(400, "key must be text up to 300 characters");
  const platform = b.platform === undefined ? "custom" : b.platform;
  if (platform !== "custom" && platform !== "facebook") throw new ApiError(400, "platform must be custom or facebook");
  const id = newId();
  await c.env.DB.prepare(
    "INSERT INTO accounts (id, platform, display_name, encrypted_access_token, status, created_at) VALUES (?, ?, ?, ?, 'connected', ?)",
  ).bind(id, platform, name, await encryptString(c.env.ENCRYPTION_KEY, JSON.stringify({ url: b.url, key })), Date.now()).run();
  return json({ ok: true, account: accountJson(await loadAccount(c.env, id)) }, 201);
}

export async function deleteAccount(c: Ctx): Promise<Response> {
  const r = await c.env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(c.params.id!).run();
  if (r.meta.changes !== 1) throw new ApiError(404, "Account not found");
  return json({ ok: true });
}

export async function customIngest(env: Env, a: AccountRow): Promise<{ url: string; key: string }> {
  if (!a.encrypted_access_token) throw new ApiError(409, `${a.display_name} has no stream settings`);
  return JSON.parse(await decryptString(env.ENCRYPTION_KEY, a.encrypted_access_token));
}

// ---------------- OAuth (YouTube via Google, Twitch) ----------------

const YT_SCOPE = "https://www.googleapis.com/auth/youtube";
const TW_SCOPE = "channel:manage:broadcast channel:read:stream_key chat:read";

function oauthCfg(env: Env, platform: string, origin: string) {
  const redirect = `${origin}/api/oauth/${platform}/callback`;
  if (platform === "youtube") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new ApiError(501, "YouTube login is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see the guide)");
    return { redirect, id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET, auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scope: YT_SCOPE };
  }
  if (platform === "twitch") {
    if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new ApiError(501, "Twitch login is not configured. Set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (see the guide)");
    return { redirect, id: env.TWITCH_CLIENT_ID, secret: env.TWITCH_CLIENT_SECRET, auth: "https://id.twitch.tv/oauth2/authorize", token: "https://id.twitch.tv/oauth2/token", scope: TW_SCOPE };
  }
  throw new ApiError(404, "Unknown platform. Use youtube or twitch");
}

export async function oauthStart(c: Ctx): Promise<Response> {
  const platform = c.params.platform!;
  const cfg = oauthCfg(c.env, platform, c.url.origin);
  const state = newId() + newId();
  await c.env.DB.prepare("INSERT INTO oauth_states (state, platform, created_at) VALUES (?, ?, ?)").bind(state, platform, Date.now()).run();
  await c.env.DB.prepare("DELETE FROM oauth_states WHERE created_at < ?").bind(Date.now() - 3600_000).run();
  const q = new URLSearchParams({ client_id: cfg.id, redirect_uri: cfg.redirect, response_type: "code", scope: cfg.scope, state });
  if (platform === "youtube") { q.set("access_type", "offline"); q.set("prompt", "consent"); q.set("include_granted_scopes", "true"); }
  if (platform === "twitch") q.set("force_verify", "true");
  return json({ ok: true, url: `${cfg.auth}?${q}`, redirectUri: cfg.redirect });
}

const page = (ok: boolean, platform: string, message: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live Studio</title>
<body style="font:18px system-ui;padding:24px;text-align:center"><h2>${ok ? "✓ Connected" : "Could not connect"}</h2><p>${message.replace(/[<>&]/g, "")}</p>
<p><a href="livestudio://oauth?status=${ok ? "ok" : "error"}&platform=${platform}" style="display:inline-block;padding:14px 22px;background:#6d4aff;color:#fff;border-radius:12px;text-decoration:none">Return to the app</a></p></body>`,
    { status: ok ? 200 : 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );

async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description ?? data.message ?? data.error ?? `HTTP ${res.status}`);
  return data;
}

export async function oauthCallback(c: Ctx): Promise<Response> {
  const platform = c.params.platform!;
  const err = c.url.searchParams.get("error");
  if (err) return page(false, platform, `The platform said: ${err}`);
  const code = c.url.searchParams.get("code"), state = c.url.searchParams.get("state");
  if (!code || !state) return page(false, platform, "Missing code or state.");
  const row = await c.env.DB.prepare("SELECT * FROM oauth_states WHERE state = ? AND platform = ?").bind(state, platform).first<{ created_at: number }>();
  await c.env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
  if (!row || Date.now() - row.created_at > 10 * 60_000) return page(false, platform, "This login link expired. Start again from the app.");
  try {
    const cfg = oauthCfg(c.env, platform, c.url.origin);
    const tok = await postForm(cfg.token, { client_id: cfg.id, client_secret: cfg.secret, code, grant_type: "authorization_code", redirect_uri: cfg.redirect });
    const access: string = tok.access_token;
    let ext: string, name: string, avatar: string | null = null, login: string | null = null;
    if (platform === "youtube") {
      const r = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { Authorization: `Bearer ${access}` } });
      const d: any = await r.json();
      const ch = d.items?.[0];
      if (!ch) return page(false, platform, "This Google account has no YouTube channel (or live streaming is not enabled on it).");
      ext = ch.id; name = ch.snippet?.title ?? "YouTube"; avatar = ch.snippet?.thumbnails?.default?.url ?? null;
    } else {
      const r = await fetch("https://api.twitch.tv/helix/users", { headers: { Authorization: `Bearer ${access}`, "Client-Id": cfg.id } });
      const d: any = await r.json();
      const u = d.data?.[0];
      if (!u) return page(false, platform, "Could not read your Twitch profile.");
      ext = u.id; name = u.display_name ?? u.login; avatar = u.profile_image_url ?? null; login = u.login;
    }
    const encAccess = await encryptString(c.env.ENCRYPTION_KEY, access);
    const encRefresh = tok.refresh_token ? await encryptString(c.env.ENCRYPTION_KEY, tok.refresh_token) : null;
    const expiry = Date.now() + (Number(tok.expires_in) || 3600) * 1000;
    const scopes = Array.isArray(tok.scope) ? tok.scope.join(" ") : String(tok.scope ?? cfg.scope);
    const existing = await c.env.DB.prepare("SELECT id, encrypted_refresh_token FROM accounts WHERE platform = ? AND external_id = ?").bind(platform, ext).first<{ id: string; encrypted_refresh_token: string | null }>();
    if (existing) {
      await c.env.DB.prepare("UPDATE accounts SET display_name = ?, avatar_url = ?, login = ?, encrypted_access_token = ?, encrypted_refresh_token = ?, token_expiry = ?, scopes = ?, status = 'connected' WHERE id = ?")
        .bind(name, avatar, login, encAccess, encRefresh ?? existing.encrypted_refresh_token, expiry, scopes, existing.id).run();
    } else {
      await c.env.DB.prepare("INSERT INTO accounts (id, platform, display_name, avatar_url, external_id, login, encrypted_access_token, encrypted_refresh_token, token_expiry, scopes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?)")
        .bind(newId(), platform, name, avatar, ext, login, encAccess, encRefresh, expiry, scopes, Date.now()).run();
    }
    return page(true, platform, `${name} is connected.`);
  } catch (e) {
    return page(false, platform, e instanceof Error ? e.message : "Login failed.");
  }
}

/** Returns a valid access token, refreshing it first if it expires within 2 minutes. */
export async function getAccessToken(env: Env, a: AccountRow): Promise<string> {
  if (a.platform !== "youtube" && a.platform !== "twitch") throw new ApiError(400, `${a.display_name} does not use a login`);
  if (!a.encrypted_access_token) throw new ApiError(409, `${a.display_name} needs to be reconnected`);
  if (a.status === "connected" && a.token_expiry && a.token_expiry - Date.now() > 120_000) return decryptString(env.ENCRYPTION_KEY, a.encrypted_access_token);
  const expired = async () => {
    await env.DB.prepare("UPDATE accounts SET status = 'expired' WHERE id = ?").bind(a.id).run();
    return new ApiError(409, `${a.display_name}: the login expired. Reconnect the account in the app`);
  };
  if (!a.encrypted_refresh_token) throw await expired();
  const cfg = oauthCfg(env, a.platform, "https://unused.invalid");
  try {
    const tok = await postForm(cfg.token, {
      client_id: cfg.id, client_secret: cfg.secret, grant_type: "refresh_token", refresh_token: await decryptString(env.ENCRYPTION_KEY, a.encrypted_refresh_token),
    });
    const refresh = tok.refresh_token ? await encryptString(env.ENCRYPTION_KEY, tok.refresh_token) : a.encrypted_refresh_token;
    await env.DB.prepare("UPDATE accounts SET encrypted_access_token = ?, encrypted_refresh_token = ?, token_expiry = ?, status = 'connected' WHERE id = ?")
      .bind(await encryptString(env.ENCRYPTION_KEY, tok.access_token), refresh, Date.now() + (Number(tok.expires_in) || 3600) * 1000, a.id).run();
    return tok.access_token;
  } catch {
    throw await expired();
  }
}
