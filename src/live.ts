// Live controls: presets, media playback (intro / outro / pre-recorded), panic.
import { assetUrl, loadAsset } from "./assets.ts";
import { ApiError, json, newId, readJson } from "./http.ts";
import type { Ctx } from "./http.ts";
import { listParticipants } from "./livekit.ts";
import { loadRow, updateScene } from "./sessions.ts";
import type { SceneState } from "./scene.ts";

const PRESET_KEYS = ["layout", "background", "showPfpWhenCameraOff", "showNameTags", "marquee", "watermark", "theme"] as const;

export async function createPreset(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const b = await readJson(c.req);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 60) throw new ApiError(400, "name must be 1 to 60 characters");
  const scene = JSON.parse(s.scene_json) as Record<string, unknown>;
  const visual: Record<string, unknown> = {};
  for (const k of PRESET_KEYS) visual[k] = scene[k];
  const id = newId();
  await c.env.DB.prepare("INSERT INTO presets (id, name, scene_json, created_at) VALUES (?, ?, ?, ?)").bind(id, name, JSON.stringify(visual), Date.now()).run();
  return json({ ok: true, preset: { id, name } }, 201);
}

export async function listPresets(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare("SELECT id, name, scene_json, created_at FROM presets ORDER BY created_at DESC LIMIT 100").all<any>();
  return json({ ok: true, presets: results.map((p) => ({ id: p.id, name: p.name, createdAt: p.created_at, scene: JSON.parse(p.scene_json) })) });
}

export async function deletePreset(c: Ctx): Promise<Response> {
  const r = await c.env.DB.prepare("DELETE FROM presets WHERE id = ?").bind(c.params.pid!).run();
  if (r.meta.changes !== 1) throw new ApiError(404, "Preset not found");
  return json({ ok: true });
}

export async function applyPreset(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const p = await c.env.DB.prepare("SELECT scene_json FROM presets WHERE id = ?").bind(c.params.pid!).first<{ scene_json: string }>();
  if (!p) throw new ApiError(404, "Preset not found");
  const r = await updateScene(c.env, s.id, "patch", JSON.parse(p.scene_json));
  return json({ ok: true, ...r });
}

const CLEAR_MEDIA = { state: "none", assetId: null, url: null, paused: null, loop: null, positionMs: null, updatedAt: null };

export async function mediaPlay(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const b = await readJson(c.req);
  if (!["intro", "outro", "prerecorded"].includes(b.kind)) throw new ApiError(400, "kind must be intro, outro or prerecorded");
  if (typeof b.assetId !== "string") throw new ApiError(400, "assetId is required");
  const a = await loadAsset(c.env, b.assetId);
  if (!["intro", "outro", "video"].includes(a.kind)) throw new ApiError(400, "That asset is not a video");
  const url = await assetUrl(c.env, a, c.url.origin);
  if (!url) throw new ApiError(409, "That video is not ready yet");
  const r = await updateScene(c.env, s.id, "patch", { media: { state: b.kind, assetId: a.id, url, paused: false, loop: b.loop === true, positionMs: 0, updatedAt: Date.now() } });
  return json({ ok: true, durationMs: a.duration, ...r });
}

export async function mediaControl(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const b = await readJson(c.req);
  const media = (JSON.parse(s.scene_json) as SceneState).media;
  if (media.state === "none") throw new ApiError(409, "Nothing is playing");
  const now = Date.now();
  const current = media.paused ? media.positionMs ?? 0 : (media.positionMs ?? 0) + (now - (media.updatedAt ?? now));
  let patch: Record<string, unknown>;
  if (b.action === "pause") patch = { paused: true, positionMs: current, updatedAt: now };
  else if (b.action === "resume") patch = { paused: false, positionMs: current, updatedAt: now };
  else if (b.action === "seek") {
    if (!Number.isFinite(b.positionMs) || b.positionMs < 0) throw new ApiError(400, "positionMs must be 0 or more");
    patch = { positionMs: b.positionMs, updatedAt: now };
  } else if (b.action === "loop") {
    if (typeof b.loop !== "boolean") throw new ApiError(400, "loop must be true or false");
    patch = { loop: b.loop, positionMs: current, updatedAt: now };
  } else throw new ApiError(400, "action must be pause, resume, seek or loop");
  const r = await updateScene(c.env, s.id, "patch", { media: patch });
  return json({ ok: true, ...r });
}

export async function mediaStop(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const r = await updateScene(c.env, s.id, "patch", { media: CLEAR_MEDIA });
  return json({ ok: true, ...r });
}

/** Cut to a safe scene right now. Returns the previous scene so the app can offer Undo (PUT it back). */
export async function panic(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const b = await readJson(c.req, true);
  const previous = JSON.parse(s.scene_json) as SceneState;
  const live = await listParticipants(c.env, s.room_name);
  const ids = new Set(previous.hiddenFromScreen);
  for (const p of live.ok ? live.data.participants ?? [] : []) ids.add(p.identity);
  const message = typeof b.message === "string" && b.message.trim() ? b.message.trim().slice(0, 200) : "We’ll be right back";
  const r = await updateScene(c.env, s.id, "patch", {
    hiddenFromScreen: [...ids].slice(-50), focusParticipantId: null, commentOnScreen: null, lowerThird: null, countdown: null, media: CLEAR_MEDIA,
    marquee: { enabled: true, text: message, position: "bottom" },
  });
  return json({ ok: true, previousScene: previous, ...r });
}
