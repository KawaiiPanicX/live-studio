import { assetUrlForAvatar } from "./avatar.ts";
import { ApiError, json, newCode, newId, pick, readJson } from "./http.ts";
import type { Ctx } from "./http.ts";
import type { Env } from "./env.ts";
import { guestRoomToken, listParticipants, muteTracks, removeParticipant, sendData, updateParticipant } from "./livekit.ts";
import { hs256Verify } from "./jwt.ts";
import { broadcast } from "./hub.ts";
import { loadRow, updateScene } from "./sessions.ts";
import type { SessionRow } from "./sessions.ts";
import { trackIsAudio, trackIsScreen, trackIsVideo } from "./livekit.ts";
import type { SceneState } from "./scene.ts";

interface InviteRow { code: string; session_id: string; type: "direct" | "request"; expires_at: number | null; max_uses: number | null; uses: number; revoked: number }
interface PartRow { id: string; session_id: string; identity: string; display_name: string; role: "admin" | "guest" | "pending"; avatar_url: string | null; camera_muted_by_admin: number; mic_muted_by_admin: number; joined_at: number | null }
interface ReqRow { id: string; session_id: string; name: string; avatar_url: string | null; status: string; created_at: number; participant_id: string | null }

const GUEST_TOKEN_SECONDS = 6 * 3600;

function inviteJson(i: InviteRow, origin: string) {
  return {
    code: i.code, sessionId: i.session_id, type: i.type, expiresAt: i.expires_at, maxUses: i.max_uses, uses: i.uses, revoked: !!i.revoked,
    link: `${origin}/join/${i.code}`, appLink: `livestudio://join/${i.code}`,
  };
}

export async function createInvite(c: Ctx): Promise<Response> {
  const session = await loadRow(c.env, c.params.id!);
  if (session.status === "ended") throw new ApiError(409, "This session has ended");
  const b = await readJson(c.req, true);
  const type = b.type === undefined ? "direct" : b.type;
  if (type !== "direct" && type !== "request") throw new ApiError(400, "type must be direct or request");
  let expiresAt: number | null = Date.now() + 24 * 3600 * 1000;
  if (b.expiresInMinutes === null) expiresAt = null;
  else if (b.expiresInMinutes !== undefined) {
    if (!Number.isInteger(b.expiresInMinutes) || b.expiresInMinutes < 1 || b.expiresInMinutes > 60 * 24 * 30) throw new ApiError(400, "expiresInMinutes must be 1 to 43200, or null for no expiry");
    expiresAt = Date.now() + b.expiresInMinutes * 60_000;
  }
  const maxUses = b.maxUses === undefined || b.maxUses === null ? null : b.maxUses;
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000)) throw new ApiError(400, "maxUses must be 1 to 1000, or null");
  const code = newCode();
  await c.env.DB.prepare("INSERT INTO invites (code, session_id, type, expires_at, max_uses, uses, revoked) VALUES (?, ?, ?, ?, ?, 0, 0)").bind(code, session.id, type, expiresAt, maxUses).run();
  const inv = await c.env.DB.prepare("SELECT * FROM invites WHERE code = ?").bind(code).first<InviteRow>();
  return json({ ok: true, invite: inviteJson(inv!, c.url.origin) }, 201);
}

export async function listInvites(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const { results } = await c.env.DB.prepare("SELECT * FROM invites WHERE session_id = ? ORDER BY rowid DESC").bind(s.id).all<InviteRow>();
  return json({ ok: true, invites: results.map((i) => inviteJson(i, c.url.origin)) });
}

export async function revokeInvite(c: Ctx): Promise<Response> {
  const r = await c.env.DB.prepare("UPDATE invites SET revoked = 1 WHERE code = ?").bind(c.params.code!.toUpperCase()).run();
  if (r.meta.changes !== 1) throw new ApiError(404, "Invite not found");
  return json({ ok: true });
}

async function inviteState(env: Env, code: string): Promise<{ invite: InviteRow; session: SessionRow } | { reason: string }> {
  const invite = await env.DB.prepare("SELECT * FROM invites WHERE code = ?").bind(code.toUpperCase()).first<InviteRow>();
  if (!invite) return { reason: "This invite link is not valid." };
  const session = await env.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(invite.session_id).first<SessionRow>();
  if (!session || session.status === "ended") return { reason: "This stream has ended." };
  if (invite.revoked) return { reason: "This invite was cancelled." };
  if (invite.expires_at !== null && invite.expires_at < Date.now()) return { reason: "This invite has expired." };
  if (invite.max_uses !== null && invite.uses >= invite.max_uses) return { reason: "This invite has reached its limit." };
  return { invite, session };
}

/** Public: lets the join page show the stream title before asking for a name. */
export async function joinInfo(c: Ctx): Promise<Response> {
  const st = await inviteState(c.env, c.params.code!);
  if ("reason" in st) return json({ ok: true, valid: false, reason: st.reason });
  return json({ ok: true, valid: true, type: st.invite.type, title: st.session.title });
}

export async function join(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (name.length < 1 || name.length > 50) throw new ApiError(400, "Enter a name (1 to 50 characters)");
  if (b.deviceId !== undefined && (typeof b.deviceId !== "string" || !/^[\w-]{8,64}$/.test(b.deviceId))) throw new ApiError(400, "deviceId is invalid");
  const st = await inviteState(c.env, c.params.code!);
  if ("reason" in st) throw new ApiError(410, st.reason);
  const { invite, session } = st;

  let avatarUrl: string | null = null;
  if (b.avatarDataUrl !== undefined && b.avatarDataUrl !== null) avatarUrl = await assetUrlForAvatar(c.env, c.url.origin, b.avatarDataUrl);
  else if (b.deviceId) {
    const prof = await c.env.DB.prepare("SELECT avatar_url FROM profiles WHERE device_id = ?").bind(b.deviceId).first<{ avatar_url: string | null }>();
    avatarUrl = prof?.avatar_url ?? null;
  }

  // Claim one use atomically so two guests cannot take the last slot together.
  const claim = await c.env.DB.prepare(
    "UPDATE invites SET uses = uses + 1 WHERE code = ? AND revoked = 0 AND (max_uses IS NULL OR uses < max_uses) AND (expires_at IS NULL OR expires_at > ?)",
  ).bind(invite.code, Date.now()).run();
  if (claim.meta.changes !== 1) throw new ApiError(410, "This invite has reached its limit.");

  if (b.deviceId) {
    await c.env.DB.prepare(
      "INSERT INTO profiles (device_id, display_name, avatar_url, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET display_name = excluded.display_name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at",
    ).bind(b.deviceId, name, avatarUrl, Date.now()).run();
  }

  const direct = invite.type === "direct";
  const pid = newId();
  const identity = `g-${newId()}`;
  await c.env.DB.prepare("INSERT INTO participants (id, session_id, identity, display_name, role, avatar_url, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(pid, session.id, identity, name, direct ? "guest" : "pending", avatarUrl, Date.now()).run();

  let requestId: string | undefined;
  if (!direct) {
    requestId = newId();
    await c.env.DB.prepare("INSERT INTO join_requests (id, session_id, name, avatar_url, status, created_at, participant_id) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
      .bind(requestId, session.id, name, avatarUrl, Date.now(), pid).run();
  }

  // New guests start backstage (green room): in the room, but not on the program until the admin adds them.
  // (updateScene also makes sure the LiveKit room exists with the scene metadata.)
  await updateScene(c.env, session.id, "patch", { hiddenFromScreen: [...(JSON.parse(session.scene_json) as SceneState).hiddenFromScreen, identity].slice(-50) }).catch(() => undefined);

  const token = await guestRoomToken(c.env, session.room_name, identity, name, { role: direct ? "guest" : "pending", avatarUrl, pid }, direct);
  if (!direct) await broadcast(c.env, "join_request", { sessionId: session.id, request: { id: requestId, pid, name, avatarUrl, status: "pending", createdAt: Date.now() } });
  return json({
    ok: true, status: direct ? "approved" : "pending", url: c.env.LIVEKIT_URL, roomName: session.room_name, identity, pid, requestId, token,
    title: session.title, expiresInSeconds: GUEST_TOKEN_SECONDS,
  }, 201);
}

// ---------- guest-authenticated endpoints (the guest's own LiveKit token is the credential) ----------

interface GuestAuth { identity: string; session: SessionRow; participant: PartRow; canPublish: boolean }

export async function requireGuest(env: Env, req: Request): Promise<GuestAuth> {
  const h = req.headers.get("Authorization") ?? "";
  const payload = h.startsWith("Bearer ") ? await hs256Verify(env.LIVEKIT_API_SECRET, h.slice(7)) : null;
  if (!payload || payload.iss !== env.LIVEKIT_API_KEY || typeof payload.sub !== "string" || !payload.sub.startsWith("g-") || !payload.video?.room) {
    throw new ApiError(401, "Invalid guest token");
  }
  const session = await env.DB.prepare("SELECT * FROM sessions WHERE room_name = ?").bind(payload.video.room).first<SessionRow>();
  if (!session) throw new ApiError(410, "This stream no longer exists.");
  const participant = await env.DB.prepare("SELECT * FROM participants WHERE session_id = ? AND identity = ?").bind(session.id, payload.sub).first<PartRow>();
  if (!participant) throw new ApiError(410, "You were removed from this stream.");
  return { identity: payload.sub, session, participant, canPublish: payload.video.canPublish === true };
}

export async function guestStatus(c: Ctx): Promise<Response> {
  const g = await requireGuest(c.env, c.req);
  const req = await c.env.DB.prepare("SELECT * FROM join_requests WHERE participant_id = ?").bind(g.participant.id).first<ReqRow>();
  const requestStatus = req?.status ?? "approved";
  if (g.session.status === "ended") throw new ApiError(410, "This stream has ended.");
  const out: Record<string, unknown> = { ok: true, role: g.participant.role, requestStatus, sessionStatus: g.session.status, cameraMutedByAdmin: !!g.participant.camera_muted_by_admin, micMutedByAdmin: !!g.participant.mic_muted_by_admin };
  // Approved before the guest was connected, or the token predates approval: hand out a publishing token.
  if (g.participant.role === "guest" && !g.canPublish) {
    out.token = await guestRoomToken(c.env, g.session.room_name, g.identity, g.participant.display_name,
      { role: "guest", avatarUrl: g.participant.avatar_url, pid: g.participant.id }, true);
  }
  return json(out);
}

export async function guestAvatar(c: Ctx): Promise<Response> {
  const g = await requireGuest(c.env, c.req);
  const b = await readJson(c.req);
  const url = await assetUrlForAvatar(c.env, c.url.origin, b.imageDataUrl);
  await setAvatar(c.env, g.session, g.participant, url, typeof b.deviceId === "string" ? b.deviceId : undefined);
  return json({ ok: true, avatarUrl: url });
}

async function setAvatar(env: Env, session: SessionRow, p: PartRow, url: string, deviceId?: string) {
  await env.DB.prepare("UPDATE participants SET avatar_url = ? WHERE id = ?").bind(url, p.id).run();
  if (deviceId && /^[\w-]{8,64}$/.test(deviceId)) await env.DB.prepare("UPDATE profiles SET avatar_url = ?, updated_at = ? WHERE device_id = ?").bind(url, Date.now(), deviceId).run();
  await updateParticipant(env, session.room_name, p.identity, { metadata: JSON.stringify({ role: p.role, avatarUrl: url, pid: p.id }) });
  await broadcast(env, "participant_updated", { sessionId: session.id, pid: p.id, identity: p.identity, avatarUrl: url });
}

export async function guestChat(c: Ctx): Promise<Response> {
  const g = await requireGuest(c.env, c.req);
  const after = Number(c.url.searchParams.get("after")) || 0;
  const { results } = await c.env.DB.prepare("SELECT id, platform, author, avatar_url, text, ts FROM chat_messages WHERE session_id = ? AND hidden = 0 AND ts > ? ORDER BY ts ASC LIMIT 50")
    .bind(g.session.id, after).all<any>();
  return json({ ok: true, messages: results.map((m) => ({ id: m.id, platform: m.platform, author: m.author, avatarUrl: m.avatar_url, text: m.text, ts: m.ts })) });
}

// ---------- admin: requests ----------

export async function listRequests(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const status = c.url.searchParams.get("status") ?? "pending";
  const { results } = await c.env.DB.prepare("SELECT * FROM join_requests WHERE session_id = ? AND status = ? ORDER BY created_at ASC").bind(s.id, status).all<ReqRow>();
  return json({ ok: true, requests: results.map((r) => ({ id: r.id, pid: r.participant_id, name: r.name, avatarUrl: r.avatar_url, status: r.status, createdAt: r.created_at })) });
}

async function decide(c: Ctx, approve: boolean): Promise<Response> {
  const r = await c.env.DB.prepare("SELECT * FROM join_requests WHERE id = ?").bind(c.params.id!).first<ReqRow>();
  if (!r) throw new ApiError(404, "Request not found");
  if (r.status !== "pending") throw new ApiError(409, `This request was already ${r.status}`);
  const session = await loadRow(c.env, r.session_id);
  const p = r.participant_id ? await c.env.DB.prepare("SELECT * FROM participants WHERE id = ?").bind(r.participant_id).first<PartRow>() : null;
  const upd = await c.env.DB.prepare("UPDATE join_requests SET status = ? WHERE id = ? AND status = 'pending'").bind(approve ? "approved" : "rejected", r.id).run();
  if (upd.meta.changes !== 1) throw new ApiError(409, "This request was already handled");
  let livekit: { ok: boolean; error?: string } = { ok: true };
  if (p) {
    if (approve) {
      await c.env.DB.prepare("UPDATE participants SET role = 'guest' WHERE id = ?").bind(p.id).run();
      const res = await updateParticipant(c.env, session.room_name, p.identity, { canPublish: true, metadata: JSON.stringify({ role: "guest", avatarUrl: p.avatar_url, pid: p.id }) });
      // 404 = the guest has not connected yet; they will pick up a publishing token from /api/guest/status.
      livekit = res.ok || res.notFound ? { ok: true } : { ok: false, error: res.error };
    } else {
      const res = await removeParticipant(c.env, session.room_name, p.identity);
      livekit = res.ok || res.notFound ? { ok: true } : { ok: false, error: res.error };
    }
  }
  await broadcast(c.env, "participant_updated", { sessionId: session.id, pid: p?.id, identity: p?.identity, role: approve ? "guest" : "rejected" });
  return json({ ok: true, status: approve ? "approved" : "rejected", livekit });
}
export const approveRequest = (c: Ctx) => decide(c, true);
export const rejectRequest = (c: Ctx) => decide(c, false);

// ---------- admin: participants ----------

async function resolve(env: Env, sessionId: string, pidOrIdentity: string): Promise<{ identity: string; row: PartRow | null }> {
  const row = await env.DB.prepare("SELECT * FROM participants WHERE session_id = ? AND (id = ? OR identity = ?)").bind(sessionId, pidOrIdentity, pidOrIdentity).first<PartRow>();
  if (row) return { identity: row.identity, row };
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(pidOrIdentity)) return { identity: pidOrIdentity, row: null }; // admin devices have no DB row
  throw new ApiError(404, "Participant not found");
}

export async function listSessionParticipants(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const scene = JSON.parse(s.scene_json) as SceneState;
  const live = await listParticipants(c.env, s.room_name);
  const online = new Map<string, any>();
  for (const p of live.ok ? (live.data.participants ?? []) : []) online.set(p.identity, p);
  const { results } = await c.env.DB.prepare("SELECT * FROM participants WHERE session_id = ? ORDER BY joined_at ASC").bind(s.id).all<PartRow>();
  const rejected = new Set(((await c.env.DB.prepare("SELECT participant_id FROM join_requests WHERE session_id = ? AND status = 'rejected'").bind(s.id).all<{ participant_id: string }>()).results).map((r) => r.participant_id));
  const out: any[] = [];
  const seen = new Set<string>();
  const describe = (identity: string, lk: any | undefined) => {
    const tracks: any[] = lk?.tracks ?? [];
    const cam = tracks.find((t) => trackIsVideo(t) && !trackIsScreen(t));
    const mic = tracks.find((t) => trackIsAudio(t) && !trackIsScreen(t));
    return { online: !!lk, cameraOn: !!cam && !pick(cam, "muted"), micOn: !!mic && !pick(mic, "muted"), screenSharing: tracks.some((t) => trackIsScreen(t) && trackIsVideo(t)) };
  };
  for (const r of results) {
    if (rejected.has(r.id)) continue;
    seen.add(r.identity);
    out.push({
      id: r.id, identity: r.identity, name: r.display_name, role: r.role, avatarUrl: r.avatar_url, ...describe(r.identity, online.get(r.identity)),
      cameraMutedByAdmin: !!r.camera_muted_by_admin, micMutedByAdmin: !!r.mic_muted_by_admin, onScreen: r.role !== "pending" && !scene.hiddenFromScreen.includes(r.identity), joinedAt: r.joined_at,
    });
  }
  for (const [identity, lk] of online) {
    if (seen.has(identity)) continue;
    out.push({ id: identity, identity, name: lk.name || identity, role: "admin", avatarUrl: null, ...describe(identity, lk), cameraMutedByAdmin: false, micMutedByAdmin: false, onScreen: !scene.hiddenFromScreen.includes(identity), joinedAt: (Number(pick(lk, "joined_at")) || 0) * 1000 || null });
  }
  return json({ ok: true, participants: out, livekitOk: live.ok, livekitError: live.error });
}

export async function participantAction(c: Ctx): Promise<Response> {
  const action = c.params.action!;
  const s = await loadRow(c.env, c.params.id!);
  const { identity, row } = await resolve(c.env, s.id, c.params.pid!);
  const setFlag = (col: "camera_muted_by_admin" | "mic_muted_by_admin", v: number) =>
    row ? c.env.DB.prepare(`UPDATE participants SET ${col} = ? WHERE id = ?`).bind(v, row.id).run() : Promise.resolve();
  let livekit: any = { ok: true };
  let extra: Record<string, unknown> = {};
  if (action === "mute-camera") {
    livekit = await muteTracks(c.env, s.room_name, identity, "camera", true);
    await setFlag("camera_muted_by_admin", 1);
    await sendData(c.env, s.room_name, identity, { action: "camera_muted_by_admin" });
  } else if (action === "mute-mic") {
    livekit = await muteTracks(c.env, s.room_name, identity, "audio", true);
    await setFlag("mic_muted_by_admin", 1);
    await sendData(c.env, s.room_name, identity, { action: "mic_muted_by_admin" });
  } else if (action === "unmute") {
    await setFlag("camera_muted_by_admin", 0); await setFlag("mic_muted_by_admin", 0);
    // LiveKit servers usually forbid remote unmute (privacy), so ask the guest's app/page to do it.
    const a = await muteTracks(c.env, s.room_name, identity, "audio", false);
    const v = await muteTracks(c.env, s.room_name, identity, "camera", false);
    const ask = await sendData(c.env, s.room_name, identity, { action: "unmute_allowed" });
    livekit = { ok: ask.ok, error: ask.error };
    extra = { serverUnmute: a.ok && v.ok, note: a.ok && v.ok ? undefined : "The guest was asked to unmute themselves (LiveKit blocks remote unmute by default)." };
  } else if (action === "remove") {
    livekit = await removeParticipant(c.env, s.room_name, identity);
    if (row) await c.env.DB.prepare("DELETE FROM participants WHERE id = ?").bind(row.id).run();
    await broadcast(c.env, "participant_left", { sessionId: s.id, identity, reason: "removed" });
    livekit = { ok: livekit.ok || livekit.notFound, error: livekit.error };
  } else if (action === "hide-from-screen" || action === "show-on-screen") {
    const scene = JSON.parse(s.scene_json) as SceneState;
    const body = await readJson(c.req, true);
    const hide = action === "hide-from-screen" ? body.hidden !== false : false;
    const next = new Set(scene.hiddenFromScreen);
    if (hide) next.add(identity); else next.delete(identity);
    const r = await updateScene(c.env, s.id, "patch", { hiddenFromScreen: [...next].slice(-50) });
    extra = { version: r.version, hiddenFromScreen: r.scene.hiddenFromScreen };
  } else {
    throw new ApiError(404, "Unknown action");
  }
  if (!livekit.ok) return json({ ok: false, error: `LiveKit: ${livekit.error ?? "failed"}`, ...extra }, 502);
  return json({ ok: true, identity, ...extra });
}

export async function renameParticipant(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  const name = typeof b.displayName === "string" ? b.displayName.trim() : "";
  if (!name || name.length > 50) throw new ApiError(400, "displayName must be 1 to 50 characters");
  const p = await c.env.DB.prepare("SELECT * FROM participants WHERE id = ?").bind(c.params.pid!).first<PartRow>();
  if (!p) throw new ApiError(404, "Participant not found");
  const s = await loadRow(c.env, p.session_id);
  await c.env.DB.prepare("UPDATE participants SET display_name = ? WHERE id = ?").bind(name, p.id).run();
  await updateParticipant(c.env, s.room_name, p.identity, { name });
  await broadcast(c.env, "participant_updated", { sessionId: s.id, pid: p.id, identity: p.identity, name });
  return json({ ok: true });
}

export async function adminAvatar(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  const p = await c.env.DB.prepare("SELECT * FROM participants WHERE id = ?").bind(c.params.pid!).first<PartRow>();
  if (!p) throw new ApiError(404, "Participant not found");
  const s = await loadRow(c.env, p.session_id);
  const url = await assetUrlForAvatar(c.env, c.url.origin, b.imageDataUrl);
  await setAvatar(c.env, s, p, url);
  return json({ ok: true, avatarUrl: url });
}
