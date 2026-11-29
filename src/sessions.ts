import type { Ctx } from "./http.ts";
import { ApiError, json, newId, readJson } from "./http.ts";
import type { Env } from "./env.ts";
import { adminRoomToken, deleteRoom, syncRoomMetadata } from "./livekit.ts";
import type { SyncResult } from "./livekit.ts";
import { broadcast } from "./hub.ts";
import { applyScenePatch, DEFAULT_SCENE, validateScene } from "./scene.ts";
import type { SceneState } from "./scene.ts";

export interface SessionRow {
  id: string;
  mode: string;
  status: string;
  title: string;
  description: string;
  thumbnail_path: string | null;
  scheduled_at: number | null;
  room_name: string;
  scene_json: string;
  scene_version: number;
  egress_id: string | null;
  recording_path: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  auto_start: number;
}

const MODES = ["live", "record_only", "live_with_video"] as const;

export function toSession(r: SessionRow) {
  return {
    id: r.id,
    mode: r.mode,
    status: r.status,
    title: r.title,
    description: r.description,
    thumbnailPath: r.thumbnail_path,
    scheduledAt: r.scheduled_at,
    roomName: r.room_name,
    scene: JSON.parse(r.scene_json) as SceneState,
    sceneVersion: r.scene_version,
    egressId: r.egress_id,
    recordingPath: r.recording_path,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    autoStart: !!r.auto_start,
  };
}

export async function loadRow(env: Env, id: string): Promise<SessionRow> {
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(id).first<SessionRow>();
  if (!row) throw new ApiError(404, "Session not found");
  return row;
}

function readFields(body: Record<string, any>, creating: boolean) {
  const out: { mode?: string; title?: string; description?: string; scheduledAt?: number | null } = {};
  const errors: string[] = [];
  if (body.mode !== undefined) {
    if (typeof body.mode === "string" && (MODES as readonly string[]).includes(body.mode)) out.mode = body.mode;
    else errors.push(`mode must be one of: ${MODES.join(", ")}`);
  }
  if (body.title !== undefined) {
    if (typeof body.title === "string" && body.title.length <= 200) out.title = body.title.trim();
    else errors.push("title must be a string up to 200 characters");
  }
  if (body.description !== undefined) {
    if (typeof body.description === "string" && body.description.length <= 5000) out.description = body.description;
    else errors.push("description must be a string up to 5000 characters");
  }
  if (body.scheduledAt !== undefined) {
    if (body.scheduledAt === null || (Number.isInteger(body.scheduledAt) && body.scheduledAt >= 0)) out.scheduledAt = body.scheduledAt;
    else errors.push("scheduledAt must be null or a time in milliseconds since 1970");
  }
  const allowed = ["mode", "title", "description", "scheduledAt"];
  for (const k of Object.keys(body)) if (!allowed.includes(k)) errors.push(`${k} is not a known field`);
  if (errors.length) throw new ApiError(400, "Invalid session fields", errors);
  if (!creating && Object.keys(out).length === 0) throw new ApiError(400, "Nothing to update");
  return out;
}

export async function createSession(c: Ctx): Promise<Response> {
  const f = readFields(await readJson(c.req, true), true);
  const id = newId();
  const roomName = `room-${newId()}`;
  await c.env.DB.prepare(
    `INSERT INTO sessions (id, mode, status, title, description, scheduled_at, room_name, scene_json, scene_version, created_at)
     VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(id, f.mode ?? "live", f.title || "Untitled stream", f.description ?? "", f.scheduledAt ?? null, roomName, JSON.stringify(DEFAULT_SCENE), Date.now())
    .run();
  const session = toSession(await loadRow(c.env, id));
  await broadcast(c.env, "session_updated", { session });
  return json({ ok: true, session }, 201);
}

export async function listSessions(c: Ctx): Promise<Response> {
  const status = c.url.searchParams.get("status");
  const limit = Math.min(Math.max(Number(c.url.searchParams.get("limit")) || 50, 1), 100);
  const valid = ["draft", "scheduled", "live", "ended"];
  if (status && !valid.includes(status)) throw new ApiError(400, `status must be one of: ${valid.join(", ")}`);
  const stmt = status
    ? c.env.DB.prepare("SELECT * FROM sessions WHERE status = ? ORDER BY created_at DESC LIMIT ?").bind(status, limit)
    : c.env.DB.prepare("SELECT * FROM sessions ORDER BY created_at DESC LIMIT ?").bind(limit);
  const { results } = await stmt.all<SessionRow>();
  return json({ ok: true, sessions: results.map(toSession) });
}

export async function getSession(c: Ctx): Promise<Response> {
  return json({ ok: true, session: toSession(await loadRow(c.env, c.params.id!)) });
}

export async function patchSession(c: Ctx): Promise<Response> {
  const row = await loadRow(c.env, c.params.id!);
  const f = readFields(await readJson(c.req), false);
  if (row.status === "ended") throw new ApiError(409, "This session has ended and can no longer be edited");
  if (f.mode !== undefined && f.mode !== row.mode && row.status !== "draft") throw new ApiError(409, "The mode can only change while the session is a draft");
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (f.mode !== undefined) { sets.push("mode = ?"); vals.push(f.mode); }
  if (f.title !== undefined) { sets.push("title = ?"); vals.push(f.title || "Untitled stream"); }
  if (f.description !== undefined) { sets.push("description = ?"); vals.push(f.description); }
  if (f.scheduledAt !== undefined) { sets.push("scheduled_at = ?"); vals.push(f.scheduledAt); }
  await c.env.DB.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, row.id).run();
  const session = toSession(await loadRow(c.env, row.id));
  await broadcast(c.env, "session_updated", { session });
  return json({ ok: true, session });
}

export async function deleteSession(c: Ctx): Promise<Response> {
  const row = await loadRow(c.env, c.params.id!);
  if (row.status === "live") throw new ApiError(409, "Stop the stream before deleting the session");
  await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(row.id).run();
  await deleteRoom(c.env, row.room_name);
  await broadcast(c.env, "session_deleted", { sessionId: row.id });
  return json({ ok: true });
}

/** Admin LiveKit join token. Also re-publishes the saved scene to the room metadata. */
export async function sessionToken(c: Ctx): Promise<Response> {
  const row = await loadRow(c.env, c.params.id!);
  if (row.status === "ended") throw new ApiError(409, "This session has ended");
  const body = await readJson(c.req, true);
  const identity = body.identity === undefined ? "admin" : body.identity;
  if (typeof identity !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(identity)) {
    throw new ApiError(400, "identity must be 1 to 64 letters, digits or _ . : -");
  }
  const name = typeof body.name === "string" && body.name.length > 0 && body.name.length <= 100 ? body.name : "Admin";
  const ttl = Math.min(Math.max(Number(body.ttl) || 6 * 3600, 60), 24 * 3600);
  const sceneSync = await syncRoomMetadata(c.env, row.room_name, row.scene_json);
  const token = await adminRoomToken(c.env, row.room_name, identity, name, ttl);
  return json({ ok: true, url: c.env.LIVEKIT_URL, roomName: row.room_name, identity, token, expiresInSeconds: ttl, sceneSync });
}

export async function getScene(c: Ctx): Promise<Response> {
  const row = await loadRow(c.env, c.params.id!);
  return json({ ok: true, scene: JSON.parse(row.scene_json), version: row.scene_version });
}

export interface SceneUpdate { scene: SceneState; version: number; sceneSync: SyncResult }

/** Validate, save (with a version check), publish to LiveKit and notify admin sockets. */
export async function updateScene(env: Env, sessionId: string, mode: "patch" | "replace", body: unknown): Promise<SceneUpdate> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await loadRow(env, sessionId);
    if (row.status === "ended") throw new ApiError(409, "This session has ended");
    const result = mode === "replace" ? validateScene(body) : applyScenePatch(JSON.parse(row.scene_json) as SceneState, body);
    if (!result.ok) throw new ApiError(400, "Invalid scene", result.errors);
    const sceneJson = JSON.stringify(result.scene);
    // Compare-and-swap on the version so two simultaneous edits never overwrite each other silently.
    const upd = await env.DB.prepare("UPDATE sessions SET scene_json = ?, scene_version = scene_version + 1 WHERE id = ? AND scene_version = ?")
      .bind(sceneJson, row.id, row.scene_version)
      .run();
    if (upd.meta.changes !== 1) continue;
    const version = row.scene_version + 1;
    const sceneSync = await syncRoomMetadata(env, row.room_name, sceneJson);
    await broadcast(env, "scene_updated", { sessionId: row.id, version, scene: result.scene });
    return { scene: result.scene, version, sceneSync };
  }
  throw new ApiError(409, "The scene changed at the same time. Try again");
}

async function writeScene(c: Ctx, replace: boolean): Promise<Response> {
  const body = await readJson(c.req);
  const r = await updateScene(c.env, c.params.id!, replace ? "replace" : "patch", body);
  return json({ ok: true, ...r });
}

export const patchScene = (c: Ctx) => writeScene(c, false);
export const putScene = (c: Ctx) => writeScene(c, true);
