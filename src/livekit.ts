// LiveKit helpers for Cloudflare Workers (WebCrypto only, no dependencies).
import type { Env } from "./env.ts";
import { hs256Sign } from "./jwt.ts";
import { pick } from "./http.ts";

export async function signJwt(
  env: Pick<Env, "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">,
  claims: Record<string, unknown>,
  ttlSeconds: number,
  nowMs: number = Date.now(),
): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  return hs256Sign(env.LIVEKIT_API_SECRET, { iss: env.LIVEKIT_API_KEY, nbf: now, exp: now + ttlSeconds, ...claims });
}

/** wss://x.livekit.cloud -> https://x.livekit.cloud */
export function httpUrl(env: Pick<Env, "LIVEKIT_URL">): string {
  return env.LIVEKIT_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:").replace(/\/+$/, "");
}

export class LiveKitError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Call a LiveKit server API (Twirp over HTTPS+JSON). */
export async function twirp(
  env: Env,
  service: "RoomService" | "Egress" | "Ingress",
  method: string,
  grant: Record<string, unknown>,
  body: Record<string, unknown> = {},
): Promise<any> {
  const token = await signJwt(env, { sub: "studio-api", video: grant }, 300);
  const res = await fetch(`${httpUrl(env)}/twirp/livekit.${service}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).msg ?? text; } catch { /* keep raw text */ }
    throw new LiveKitError(`${service}.${method} failed (${res.status}): ${msg}`, res.status);
  }
  return text ? JSON.parse(text) : {};
}

export interface SyncResult {
  ok: boolean;
  created?: boolean;
  error?: string;
}

/**
 * Publish the scene JSON as the LiveKit room metadata (the Overlay Page reads it).
 * If the room does not exist yet it is created with the metadata already set.
 * Never throws: the scene is saved in D1 either way and is re-published on the next token request.
 */
export async function syncRoomMetadata(env: Env, roomName: string, metadata: string): Promise<SyncResult> {
  try {
    await twirp(env, "RoomService", "UpdateRoomMetadata", { roomAdmin: true, room: roomName }, { room: roomName, metadata });
    return { ok: true, created: false };
  } catch (e) {
    if (e instanceof LiveKitError && e.status === 404) {
      try {
        await twirp(env, "RoomService", "CreateRoom", { roomCreate: true }, { name: roomName, metadata, empty_timeout: 1800 });
        return { ok: true, created: true };
      } catch (e2) {
        return { ok: false, error: e2 instanceof Error ? e2.message : String(e2) };
      }
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function deleteRoom(env: Env, roomName: string): Promise<void> {
  try {
    await twirp(env, "RoomService", "DeleteRoom", { roomCreate: true }, { room: roomName });
  } catch {
    /* room may not exist; nothing to clean up */
  }
}

/** LiveKit join token for the admin (full room admin rights). */
export function adminRoomToken(env: Env, roomName: string, identity: string, name: string, ttlSeconds: number): Promise<string> {
  return signJwt(
    env,
    {
      sub: identity,
      name,
      metadata: JSON.stringify({ role: "admin" }),
      video: { room: roomName, roomJoin: true, roomAdmin: true, canPublish: true, canSubscribe: true, canPublishData: true },
    },
    ttlSeconds,
  );
}

/** Join token for a guest. canPublish is false while a request-to-join is still pending. */
export function guestRoomToken(
  env: Env, roomName: string, identity: string, name: string, metadata: Record<string, unknown>, canPublish: boolean, ttlSeconds = 6 * 3600,
): Promise<string> {
  return signJwt(
    env,
    { sub: identity, name, metadata: JSON.stringify(metadata), video: { room: roomName, roomJoin: true, canPublish, canSubscribe: true, canPublishData: true } },
    ttlSeconds,
  );
}

export interface LkResult { ok: boolean; error?: string; notFound?: boolean; data?: any }

async function attempt(fn: () => Promise<any>): Promise<LkResult> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), notFound: e instanceof LiveKitError && e.status === 404 };
  }
}

const roomGrant = (room: string) => ({ roomAdmin: true, room });

export const updateParticipant = (env: Env, room: string, identity: string, patch: { metadata?: string; name?: string; canPublish?: boolean }) =>
  attempt(() => twirp(env, "RoomService", "UpdateParticipant", roomGrant(room), {
    room, identity,
    ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.canPublish !== undefined ? { permission: { can_subscribe: true, can_publish: patch.canPublish, can_publish_data: true } } : {}),
  }));

export const removeParticipant = (env: Env, room: string, identity: string) =>
  attempt(() => twirp(env, "RoomService", "RemoveParticipant", roomGrant(room), { room, identity }));

export const getParticipant = (env: Env, room: string, identity: string) =>
  attempt(() => twirp(env, "RoomService", "GetParticipant", roomGrant(room), { room, identity }));

export const listParticipants = (env: Env, room: string) =>
  attempt(() => twirp(env, "RoomService", "ListParticipants", roomGrant(room), { room }));

export const sendData = (env: Env, room: string, identity: string, payload: unknown, topic = "admin") =>
  attempt(() => twirp(env, "RoomService", "SendData", roomGrant(room), {
    room, topic, kind: "RELIABLE", destination_identities: [identity],
    data: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(payload)))),
  }));

const isType = (v: unknown, name: string, num: number) => v === name || v === num;
export const trackIsAudio = (t: any) => isType(pick(t, "type"), "AUDIO", 0);
export const trackIsVideo = (t: any) => isType(pick(t, "type"), "VIDEO", 1);
export const trackIsScreen = (t: any) => { const s = pick(t, "source"); return s === "SCREEN_SHARE" || s === "SCREEN_SHARE_AUDIO" || s === 3 || s === 4; };

/** Mute (or unmute) published tracks of one kind for a participant. Returns how many tracks changed. */
export async function muteTracks(env: Env, room: string, identity: string, kind: "audio" | "camera", muted: boolean): Promise<LkResult & { changed?: number }> {
  const p = await getParticipant(env, room, identity);
  if (!p.ok) return p;
  const tracks: any[] = p.data.tracks ?? [];
  const wanted = tracks.filter((t) => (kind === "audio" ? trackIsAudio(t) && !trackIsScreen(t) : trackIsVideo(t) && !trackIsScreen(t)));
  let changed = 0;
  for (const t of wanted) {
    const r = await attempt(() => twirp(env, "RoomService", "MutePublishedTrack", roomGrant(room), { room, identity, track_sid: pick(t, "sid"), muted }));
    if (!r.ok) return { ...r, changed };
    changed++;
  }
  return { ok: true, changed };
}
