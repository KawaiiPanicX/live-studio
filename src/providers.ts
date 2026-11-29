// Platform providers: ingest + broadcast setup per destination. Verified against the public API docs I know;
// NOT exercised against live Google/Twitch accounts here (see the guide).
import { customIngest, getAccessToken } from "./accounts.ts";
import type { AccountRow } from "./accounts.ts";
import { blobBytes } from "./assets.ts";
import type { Env } from "./env.ts";
import { ApiError } from "./http.ts";

export interface DestRow {
  id: string; session_id: string; account_id: string; enabled: number; title_override: string | null; description_override: string | null;
  thumbnail_override: string | null; visibility: string | null; category: string | null; tags: string | null; scheduled_at_override: number | null;
  broadcast_id: string | null; rtmp_url: string | null; stream_key_encrypted: string | null; status: string; error: string | null; chat_id: string | null; stream_id: string | null;
}
export interface SessionLite { id: string; title: string; description: string; thumbnail_path: string | null; scheduled_at: number | null }
export interface Prepared { rtmpUrl: string; key: string; broadcastId?: string; streamId?: string; chatId?: string }

export function effective(d: DestRow, s: SessionLite) {
  return {
    title: (d.title_override ?? s.title) || "Live stream",
    description: d.description_override ?? s.description,
    thumbnail: d.thumbnail_override ?? s.thumbnail_path,
    visibility: d.visibility ?? "public",
    scheduledAt: d.scheduled_at_override ?? s.scheduled_at,
    category: d.category,
    tags: d.tags ? (JSON.parse(d.tags) as string[]) : [],
  };
}

async function call(label: string, url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try { res = await fetch(url, init); } catch (e) { throw new ApiError(502, `${label}: network error (${e instanceof Error ? e.message : e})`); }
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const reason = data?.error?.errors?.[0]?.reason;
    let msg = data?.error?.message ?? data?.message ?? text.slice(0, 200);
    if (reason === "quotaExceeded" || reason === "rateLimitExceeded") msg = "daily API quota used up. It resets at midnight Pacific time";
    if (reason === "liveStreamingNotEnabled") msg = "live streaming is not enabled on this channel yet (YouTube needs up to 24 hours after you enable it)";
    throw new ApiError(502, `${label}: ${msg}`);
  }
  return data ?? {};
}

const jsonInit = (token: string, method: string, body?: unknown, extra: Record<string, string> = {}): RequestInit => ({
  method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
});

async function thumbnailBytes(env: Env, ref: string | null) {
  if (!ref) return null;
  const id = ref.startsWith("blob:") ? ref.slice(5) : ref;
  return blobBytes(env, id);
}

async function prepareYouTube(env: Env, a: AccountRow, d: DestRow, s: SessionLite): Promise<Prepared> {
  const token = await getAccessToken(env, a);
  const e = effective(d, s);
  const priv = ["public", "unlisted", "private"].includes(e.visibility) ? e.visibility : "public";
  const stream = await call("YouTube", "https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn,contentDetails", jsonInit(token, "POST", {
    snippet: { title: `${e.title}`.slice(0, 80) },
    cdn: { frameRate: "variable", ingestionType: "rtmp", resolution: "variable" },
    contentDetails: { isReusable: false },
  }));
  const start = new Date(e.scheduledAt && e.scheduledAt > Date.now() ? e.scheduledAt : Date.now() + 15_000).toISOString();
  const bc = await call("YouTube", "https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status,contentDetails", jsonInit(token, "POST", {
    snippet: { title: e.title.slice(0, 100), description: e.description.slice(0, 5000), scheduledStartTime: start },
    status: { privacyStatus: priv, selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: true, enableDvr: true, latencyPreference: "low" },
  }));
  await call("YouTube", `https://www.googleapis.com/youtube/v3/liveBroadcasts/bind?id=${bc.id}&part=id,contentDetails&streamId=${stream.id}`, jsonInit(token, "POST"));
  const thumb = await thumbnailBytes(env, e.thumbnail);
  if (thumb) {
    await call("YouTube thumbnail", `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${bc.id}`,
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": thumb.contentType }, body: thumb.bytes }).catch(() => undefined);
  }
  if (e.category || e.tags.length) {
    await call("YouTube details", "https://www.googleapis.com/youtube/v3/videos?part=snippet", jsonInit(token, "PUT", {
      id: bc.id, snippet: { title: e.title.slice(0, 100), description: e.description.slice(0, 5000), categoryId: e.category || "22", tags: e.tags },
    })).catch(() => undefined);
  }
  const ing = stream.cdn?.ingestionInfo;
  if (!ing?.ingestionAddress || !ing?.streamName) throw new ApiError(502, "YouTube did not return an ingest address");
  return { rtmpUrl: ing.ingestionAddress, key: ing.streamName, broadcastId: bc.id, streamId: stream.id, chatId: bc.snippet?.liveChatId };
}

async function prepareTwitch(env: Env, a: AccountRow, d: DestRow, s: SessionLite): Promise<Prepared> {
  const token = await getAccessToken(env, a);
  const headers = { Authorization: `Bearer ${token}`, "Client-Id": env.TWITCH_CLIENT_ID ?? "" };
  const e = effective(d, s);
  const keyRes = await call("Twitch", `https://api.twitch.tv/helix/streams/key?broadcaster_id=${a.external_id}`, { headers });
  const key = keyRes.data?.[0]?.stream_key;
  if (!key) throw new ApiError(502, "Twitch did not return a stream key (reconnect the account to grant the stream-key permission)");
  const patch: Record<string, unknown> = { title: e.title.slice(0, 140) };
  if (e.tags.length) patch.tags = e.tags.slice(0, 10).map((t) => t.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 25)).filter(Boolean);
  if (e.category) {
    const cat = await call("Twitch", `https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(e.category)}&first=1`, { headers });
    if (cat.data?.[0]?.id) patch.game_id = cat.data[0].id;
  }
  await call("Twitch", `https://api.twitch.tv/helix/channels?broadcaster_id=${a.external_id}`, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(patch) });
  return { rtmpUrl: "rtmp://live.twitch.tv/app", key };
}

/** Creates the broadcast (where the API allows it) and returns the RTMP ingest. */
export async function prepareDestination(env: Env, a: AccountRow, d: DestRow, s: SessionLite): Promise<Prepared> {
  if (a.platform === "youtube") return prepareYouTube(env, a, d, s);
  if (a.platform === "twitch") return prepareTwitch(env, a, d, s);
  const c = await customIngest(env, a);
  return { rtmpUrl: c.url, key: c.key };
}

export const joinIngest = (url: string, key: string) => (key ? `${url.replace(/\/+$/, "")}/${key}` : url);

/** Ends the platform broadcast after the stream stops. Best effort. */
export async function endDestination(env: Env, a: AccountRow, d: DestRow): Promise<void> {
  if (a.platform !== "youtube" || !d.broadcast_id) return;
  try {
    const token = await getAccessToken(env, a);
    await call("YouTube", `https://www.googleapis.com/youtube/v3/liveBroadcasts/transition?broadcastStatus=complete&id=${d.broadcast_id}&part=status`, jsonInit(token, "POST"));
  } catch { /* already complete, or the token expired; nothing more to do */ }
}
