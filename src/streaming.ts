// Destinations, preflight, start/stop (LiveKit Egress), per-destination control, live status, scheduling.
import { CAPABILITIES, getAccessToken, loadAccount } from "./accounts.ts";
import { storeImage } from "./assets.ts";
import { startChatForSession, chatHubCall } from "./chat.ts";
import { decryptString, encryptString } from "./crypto.ts";
import type { Env } from "./env.ts";
import { broadcast } from "./hub.ts";
import { ApiError, json, newId, pick, readJson } from "./http.ts";
import type { Ctx } from "./http.ts";
import { recallOrigin } from "./kv.ts";
import { deleteRoom, syncRoomMetadata, twirp } from "./livekit.ts";
import { endDestination, joinIngest, prepareDestination } from "./providers.ts";
import type { DestRow } from "./providers.ts";
import { s3Config, s3Request } from "./s3.ts";
import { loadRow, toSession } from "./sessions.ts";
import type { SessionRow } from "./sessions.ts";
import { presignUrl } from "./s3.ts";

type DestJoined = DestRow & { a_platform: string; a_name: string };

const destSql = "SELECT d.*, a.platform AS a_platform, a.display_name AS a_name FROM session_destinations d JOIN accounts a ON a.id = d.account_id WHERE d.session_id = ?";

async function loadDests(env: Env, sessionId: string, onlyEnabled = false): Promise<DestJoined[]> {
  const { results } = await env.DB.prepare(destSql + (onlyEnabled ? " AND d.enabled = 1" : "") + " ORDER BY d.rowid").bind(sessionId).all<DestJoined>();
  return results;
}

const destJson = (d: DestJoined) => ({
  id: d.id, accountId: d.account_id, platform: d.a_platform, accountName: d.a_name, enabled: !!d.enabled,
  titleOverride: d.title_override, descriptionOverride: d.description_override, thumbnailOverride: d.thumbnail_override ? true : false,
  visibility: d.visibility, category: d.category, tags: d.tags ? JSON.parse(d.tags) : [], scheduledAtOverride: d.scheduled_at_override,
  status: d.status, error: d.error, prepared: !!d.rtmp_url,
});

export async function listDestinations(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  return json({ ok: true, destinations: (await loadDests(c.env, s.id)).map(destJson) });
}

const strOrNull = (v: unknown, max: number, name: string): string | null => {
  if (v === null) return null;
  if (typeof v !== "string" || v.length > max) throw new ApiError(400, `${name} must be text up to ${max} characters, or null`);
  return v;
};

export async function upsertDestination(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  if (s.status === "ended") throw new ApiError(409, "This session has ended");
  const b = await readJson(c.req);
  if (typeof b.accountId !== "string") throw new ApiError(400, "accountId is required");
  const account = await loadAccount(c.env, b.accountId);
  const caps = CAPABILITIES[account.platform] as Record<string, boolean>;
  const known: Record<string, string | null> = { accountId: null, enabled: null, titleOverride: "title", descriptionOverride: "description", thumbnailDataUrl: "thumbnail", visibility: "visibility", category: "category", tags: "tags", scheduledAtOverride: "schedule" };
  const problems: string[] = [];
  for (const [k, v] of Object.entries(b)) {
    if (!(k in known)) problems.push(`${k} is not a known field`);
    else if (known[k] && !caps[known[k]!] && v !== null) problems.push(`${k} is not supported for ${account.platform}`);
  }
  if (problems.length) throw new ApiError(400, "Invalid destination settings", problems);
  if (s.status === "live" && Object.keys(b).some((k) => k !== "accountId" && k !== "enabled")) throw new ApiError(409, "Only the on/off switch can change while live");

  const cols: Record<string, unknown> = {};
  if (b.enabled !== undefined) { if (typeof b.enabled !== "boolean") throw new ApiError(400, "enabled must be true or false"); cols.enabled = b.enabled ? 1 : 0; }
  let metaChanged = false;
  const set = (col: string, v: unknown) => { cols[col] = v; metaChanged = true; };
  if ("titleOverride" in b) set("title_override", strOrNull(b.titleOverride, 200, "titleOverride"));
  if ("descriptionOverride" in b) set("description_override", strOrNull(b.descriptionOverride, 5000, "descriptionOverride"));
  if ("category" in b) set("category", strOrNull(b.category, 100, "category"));
  if ("visibility" in b) {
    if (b.visibility !== null && !["public", "unlisted", "private"].includes(b.visibility)) throw new ApiError(400, "visibility must be public, unlisted, private or null");
    set("visibility", b.visibility);
  }
  if ("tags" in b) {
    if (b.tags !== null && (!Array.isArray(b.tags) || b.tags.length > 15 || b.tags.some((t: unknown) => typeof t !== "string" || t.length > 50))) throw new ApiError(400, "tags must be up to 15 short texts");
    set("tags", b.tags === null ? null : JSON.stringify(b.tags));
  }
  if ("scheduledAtOverride" in b) {
    if (b.scheduledAtOverride !== null && (!Number.isInteger(b.scheduledAtOverride) || b.scheduledAtOverride < 0)) throw new ApiError(400, "scheduledAtOverride must be null or milliseconds since 1970");
    set("scheduled_at_override", b.scheduledAtOverride);
  }
  if ("thumbnailDataUrl" in b) set("thumbnail_override", b.thumbnailDataUrl === null ? null : `blob:${await storeImage(c.env, b.thumbnailDataUrl)}`);

  const existing = await c.env.DB.prepare("SELECT id FROM session_destinations WHERE session_id = ? AND account_id = ?").bind(s.id, account.id).first<{ id: string }>();
  let id = existing?.id;
  if (existing) {
    const sets = Object.keys(cols).map((k) => `${k} = ?`);
    if (metaChanged) sets.push("rtmp_url = NULL", "stream_key_encrypted = NULL", "broadcast_id = NULL", "stream_id = NULL", "chat_id = NULL", "status = 'idle'", "error = NULL");
    if (sets.length) await c.env.DB.prepare(`UPDATE session_destinations SET ${sets.join(", ")} WHERE id = ?`).bind(...Object.values(cols), existing.id).run();
  } else {
    id = newId();
    const names = ["id", "session_id", "account_id", ...Object.keys(cols)];
    await c.env.DB.prepare(`INSERT INTO session_destinations (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).bind(id, s.id, account.id, ...Object.values(cols)).run();
  }
  const d = (await loadDests(c.env, s.id)).find((x) => x.id === id)!;
  return json({ ok: true, destination: destJson(d) }, existing ? 200 : 201);
}

export async function deleteDestination(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  if (s.status === "live") throw new ApiError(409, "Use the stop switch while live");
  const r = await c.env.DB.prepare("DELETE FROM session_destinations WHERE id = ? AND session_id = ?").bind(c.params.did!, s.id).run();
  if (r.meta.changes !== 1) throw new ApiError(404, "Destination not found");
  return json({ ok: true });
}

// ---------- preparing ingests ----------

async function prepareOne(env: Env, s: SessionRow, d: DestRow): Promise<{ ok: boolean; error?: string }> {
  if (d.rtmp_url && d.stream_key_encrypted) return { ok: true };
  try {
    const a = await loadAccount(env, d.account_id);
    const p = await prepareDestination(env, a, d, s);
    await env.DB.prepare("UPDATE session_destinations SET rtmp_url = ?, stream_key_encrypted = ?, broadcast_id = ?, stream_id = ?, chat_id = ?, status = 'ready', error = NULL WHERE id = ?")
      .bind(p.rtmpUrl, await encryptString(env.ENCRYPTION_KEY, p.key), p.broadcastId ?? null, p.streamId ?? null, p.chatId ?? null, d.id).run();
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await env.DB.prepare("UPDATE session_destinations SET status = 'error', error = ? WHERE id = ?").bind(msg, d.id).run();
    return { ok: false, error: msg };
  }
}

const ingestUrl = async (env: Env, d: DestRow) => joinIngest(d.rtmp_url!, await decryptString(env.ENCRYPTION_KEY, d.stream_key_encrypted!));

async function rtmpReachable(url: string): Promise<{ ok: boolean; detail: string }> {
  let connect: typeof import("cloudflare:sockets").connect;
  try { ({ connect } = await import("cloudflare:sockets")); }
  catch { return { ok: true, detail: "reachability check unavailable in this environment" }; } // e.g. unit tests outside Workers
  try {
    const u = new URL(url);
    const port = Number(u.port) || (u.protocol === "rtmps:" ? 443 : 1935);
    const sock = connect({ hostname: u.hostname, port });
    await Promise.race([sock.opened, new Promise((_r, rej) => setTimeout(() => rej(new Error("timed out")), 4000))]);
    sock.close();
    return { ok: true, detail: `${u.hostname}:${port} accepts connections` };
  } catch (e) {
    return { ok: false, detail: `Cannot reach the RTMP server (${e instanceof Error ? e.message : e})` };
  }
}

export interface Check { id: string; label: string; ok: boolean; detail?: string }

export async function runPreflight(env: Env, s: SessionRow): Promise<{ ok: boolean; checks: Check[] }> {
  const checks: Check[] = [];
  const dests = await loadDests(env, s.id, true);
  if (s.mode === "record_only") checks.push({ id: "storage", label: "Recording storage configured", ok: !!s3Config(env), detail: s3Config(env) ? undefined : "Set the S3_* secrets to record" });
  else checks.push({ id: "destinations", label: "At least one destination selected", ok: dests.length > 0, detail: dests.length ? `${dests.length} selected` : "Turn on an account in Setup" });
  try { await twirp(env, "RoomService", "ListRooms", { roomList: true }); checks.push({ id: "livekit", label: "Video server reachable", ok: true }); }
  catch (e) { checks.push({ id: "livekit", label: "Video server reachable", ok: false, detail: e instanceof Error ? e.message : String(e) }); }
  for (const d of dests) {
    const a = await loadAccount(env, d.account_id);
    if (a.platform === "youtube" || a.platform === "twitch") {
      try { await getAccessToken(env, a); checks.push({ id: `token:${d.id}`, label: `${a.display_name}: login valid`, ok: true }); }
      catch (e) { checks.push({ id: `token:${d.id}`, label: `${a.display_name}: login valid`, ok: false, detail: e instanceof Error ? e.message : String(e) }); continue; }
    }
    const r = await prepareOne(env, s, d);
    checks.push({ id: `broadcast:${d.id}`, label: `${a.display_name}: ${a.platform === "youtube" ? "broadcast created" : "stream settings ready"}`, ok: r.ok, detail: r.error });
    if (r.ok) {
      const fresh = await env.DB.prepare("SELECT rtmp_url FROM session_destinations WHERE id = ?").bind(d.id).first<{ rtmp_url: string }>();
      const reach = await rtmpReachable(fresh!.rtmp_url);
      checks.push({ id: `rtmp:${d.id}`, label: `${a.display_name}: server reachable`, ok: reach.ok, detail: reach.detail });
    }
  }
  checks.push({ id: "server", label: "Server load", ok: true, detail: "LiveKit Cloud does not expose CPU stats; it scales the video workers for you" });
  return { ok: checks.every((c) => c.ok), checks };
}

export async function preflight(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  if (s.status === "ended") throw new ApiError(409, "This session has ended");
  const r = await runPreflight(c.env, s);
  return json({ ok: true, ready: r.ok, checks: r.checks, destinations: (await loadDests(c.env, s.id)).map(destJson) });
}

// ---------- start / stop ----------

const EGRESS_NAMES = ["EGRESS_STARTING", "EGRESS_ACTIVE", "EGRESS_ENDING", "EGRESS_COMPLETE", "EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED"];
const egressName = (v: unknown) => (typeof v === "number" ? EGRESS_NAMES[v] ?? String(v) : String(v ?? ""));
const egressRunning = (n: string) => n === "EGRESS_STARTING" || n === "EGRESS_ACTIVE";
function streamState(v: unknown): "live" | "stopped" | "error" {
  const n = typeof v === "number" ? ["ACTIVE", "FINISHED", "FAILED"][v] : String(v ?? "");
  return n === "ACTIVE" ? "live" : n === "FINISHED" ? "stopped" : "error";
}

async function getEgress(env: Env, egressId: string): Promise<any | null> {
  try {
    const r = await twirp(env, "Egress", "ListEgress", { roomRecord: true }, { egress_id: egressId });
    return (r.items ?? [])[0] ?? null;
  } catch { return null; }
}

async function setSession(env: Env, id: string, patch: Record<string, unknown>) {
  const names = Object.keys(patch);
  await env.DB.prepare(`UPDATE sessions SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`).bind(...Object.values(patch), id).run();
  const s = await loadRow(env, id);
  await broadcast(env, "session_updated", { session: toSession(s) });
  return s;
}

async function setDestStatus(env: Env, sessionId: string, d: DestRow, status: string, error: string | null) {
  if (d.status === status && (d.error ?? null) === error) return;
  await env.DB.prepare("UPDATE session_destinations SET status = ?, error = ? WHERE id = ?").bind(status, error, d.id).run();
  await broadcast(env, "destination_status", { sessionId, destinationId: d.id, status, error });
}

export async function startCore(env: Env, origin: string, sessionId: string, opts: { preset?: string } = {}) {
  let s = await loadRow(env, sessionId);
  if (s.status === "ended") throw new ApiError(409, "This session has ended");
  if (s.status === "live") {
    const info = s.egress_id ? await getEgress(env, s.egress_id) : null;
    if (info && egressRunning(egressName(pick(info, "status")))) throw new ApiError(409, "Already live");
  }
  if (opts.preset !== undefined && opts.preset !== "720p30" && opts.preset !== "1080p30") throw new ApiError(400, "preset must be 720p30 or 1080p30");
  const record = s.mode === "record_only";
  const cfg = s3Config(env);
  if (record && !cfg) throw new ApiError(501, "Recording needs storage. Set the S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY secrets");
  const dests = record ? [] : await loadDests(env, s.id, true);
  if (!record && dests.length === 0) throw new ApiError(400, "Turn on at least one destination first");

  const sync = await syncRoomMetadata(env, s.room_name, s.scene_json);
  if (!sync.ok) throw new ApiError(502, `Could not prepare the room: ${sync.error}`);

  // Each destination is prepared on its own: one failing platform never blocks the others.
  const urls: string[] = [];
  const failures: { destinationId: string; error: string }[] = [];
  const started: DestRow[] = [];
  for (const d of dests) {
    const r = await prepareOne(env, s, d);
    if (!r.ok) { failures.push({ destinationId: d.id, error: r.error! }); continue; }
    const fresh = (await env.DB.prepare("SELECT * FROM session_destinations WHERE id = ?").bind(d.id).first<DestRow>())!;
    urls.push(await ingestUrl(env, fresh));
    started.push(fresh);
  }
  if (!record && urls.length === 0) throw new ApiError(502, "No destination could be prepared", failures.map((f) => f.error));

  const req: Record<string, unknown> = {
    room_name: s.room_name, layout: "overlay", custom_base_url: `${origin}/overlay/`,
    preset: opts.preset === "1080p30" ? "H264_1080P_30" : "H264_720P_30",
  };
  if (record) req.file_outputs = [{ file_type: "MP4", filepath: `recordings/${s.id}.mp4`, s3: { access_key: cfg!.accessKey, secret: cfg!.secretKey, region: cfg!.region, endpoint: cfg!.endpoint, bucket: cfg!.bucket, force_path_style: true } }];
  else req.stream_outputs = [{ protocol: "RTMP", urls }];

  let info: any;
  try { info = await twirp(env, "Egress", "StartRoomCompositeEgress", { roomRecord: true }, req); }
  catch (e) { throw new ApiError(502, e instanceof Error ? e.message : String(e)); }

  const egressId = pick(info, "egress_id");
  s = await setSession(env, s.id, { status: "live", egress_id: egressId, started_at: Date.now(), ended_at: null, ...(record ? { recording_path: `recordings/${s.id}.mp4` } : {}) });
  for (const d of started) await setDestStatus(env, s.id, d, "connecting", null);
  await startChatForSession(env, s.id).catch(() => 0);
  await broadcast(env, "egress_status", { sessionId: s.id, status: "starting", egressId });
  return { session: s, failures };
}

export async function startSession(c: Ctx): Promise<Response> {
  const b = await readJson(c.req, true);
  const r = await startCore(c.env, c.url.origin, c.params.id!, { preset: b.preset });
  return json({ ok: true, session: toSession(r.session), failures: r.failures, destinations: (await loadDests(c.env, r.session.id)).map(destJson) });
}

export async function stopSession(c: Ctx): Promise<Response> {
  let s = await loadRow(c.env, c.params.id!);
  if (s.status !== "live") throw new ApiError(409, "This session is not live");
  let stopError: string | undefined;
  if (s.egress_id) {
    try { await twirp(c.env, "Egress", "StopEgress", { roomRecord: true }, { egress_id: s.egress_id }); }
    catch (e) { stopError = e instanceof Error ? e.message : String(e); }
  }
  for (const d of await loadDests(c.env, s.id, true)) {
    if (d.rtmp_url) await endDestination(c.env, await loadAccount(c.env, d.account_id), d);
    await setDestStatus(c.env, s.id, d, "stopped", null);
  }
  await chatHubCall(c.env, "/stop", { sessionId: s.id });
  s = await setSession(c.env, s.id, { status: "ended", ended_at: Date.now() });
  await broadcast(c.env, "egress_status", { sessionId: s.id, status: "ended" });
  await deleteRoom(c.env, s.room_name);
  return json({ ok: true, session: toSession(s), warning: stopError ? `The server reported: ${stopError}` : undefined });
}

export async function destinationControl(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const action = c.params.action!;
  if (action !== "start" && action !== "stop") throw new ApiError(404, "Unknown action");
  const d = await c.env.DB.prepare("SELECT * FROM session_destinations WHERE id = ? AND session_id = ?").bind(c.params.did!, s.id).first<DestRow>();
  if (!d) throw new ApiError(404, "Destination not found");
  if (s.status !== "live" || !s.egress_id) {
    // Not streaming yet: just flip the switch for the next start.
    await c.env.DB.prepare("UPDATE session_destinations SET enabled = ? WHERE id = ?").bind(action === "start" ? 1 : 0, d.id).run();
    return json({ ok: true, enabled: action === "start" });
  }
  if (action === "start") {
    const r = await prepareOne(c.env, s, d);
    if (!r.ok) throw new ApiError(502, r.error!);
    const fresh = (await c.env.DB.prepare("SELECT * FROM session_destinations WHERE id = ?").bind(d.id).first<DestRow>())!;
    try { await twirp(c.env, "Egress", "UpdateStream", { roomRecord: true }, { egress_id: s.egress_id, add_output_urls: [await ingestUrl(c.env, fresh)] }); }
    catch (e) { await setDestStatus(c.env, s.id, fresh, "error", e instanceof Error ? e.message : String(e)); throw new ApiError(502, e instanceof Error ? e.message : String(e)); }
    await c.env.DB.prepare("UPDATE session_destinations SET enabled = 1 WHERE id = ?").bind(d.id).run();
    await setDestStatus(c.env, s.id, fresh, "connecting", null);
    await startChatForSession(c.env, s.id).catch(() => 0);
  } else {
    if (d.rtmp_url && d.stream_key_encrypted) {
      try { await twirp(c.env, "Egress", "UpdateStream", { roomRecord: true }, { egress_id: s.egress_id, remove_output_urls: [await ingestUrl(c.env, d)] }); } catch { /* already gone */ }
    }
    await endDestination(c.env, await loadAccount(c.env, d.account_id), d);
    await c.env.DB.prepare("UPDATE session_destinations SET enabled = 0 WHERE id = ?").bind(d.id).run();
    await setDestStatus(c.env, s.id, d, "stopped", null);
  }
  return json({ ok: true });
}

/** Polls Egress and maps each RTMP target to its destination. Stream URLs (which contain keys) never leave the server. */
export async function refreshLive(env: Env, s: SessionRow) {
  if (s.status !== "live" || !s.egress_id) return { egressStatus: s.status === "ended" ? "ended" : "idle", error: undefined as string | undefined };
  const info = await getEgress(env, s.egress_id);
  if (!info) return { egressStatus: "unknown", error: "Could not read the stream status from the video server" };
  const results: any[] = pick(info, "stream_results") ?? [];
  for (const d of await loadDests(env, s.id, true)) {
    if (!d.rtmp_url || !d.stream_key_encrypted) continue;
    const url = await ingestUrl(env, d);
    const r = results.find((x) => x.url === url);
    if (!r) continue;
    const st = streamState(pick(r, "status"));
    await setDestStatus(env, s.id, d, st, st === "error" ? (r.error || "The platform closed the connection") : null);
  }
  return { egressStatus: egressName(pick(info, "status")), error: pick(info, "error") || undefined };
}

export async function liveStatus(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const r = await refreshLive(c.env, s);
  return json({
    ok: true, sessionStatus: s.status, egressStatus: r.egressStatus, egressError: r.error, elapsedMs: s.started_at && s.status === "live" ? Date.now() - s.started_at : 0,
    destinations: (await loadDests(c.env, s.id)).map(destJson),
    note: "CPU and dropped-frame counters are not exposed by LiveKit Cloud; use the app's own connection stats for bitrate.",
  });
}

// ---------- scheduling, recording, cron ----------

export async function scheduleSession(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  if (s.status !== "draft" && s.status !== "scheduled") throw new ApiError(409, "Only draft sessions can be scheduled");
  const b = await readJson(c.req);
  if (!Number.isInteger(b.scheduledAt) || b.scheduledAt < Date.now() + 30_000) throw new ApiError(400, "scheduledAt must be at least a minute in the future (milliseconds since 1970)");
  if (b.autoStart !== undefined && typeof b.autoStart !== "boolean") throw new ApiError(400, "autoStart must be true or false");
  const updated = await setSession(c.env, s.id, { status: "scheduled", scheduled_at: b.scheduledAt, auto_start: b.autoStart ? 1 : 0 });
  const pre = await runPreflight(c.env, updated); // creates YouTube broadcasts ahead of time where the API allows it
  return json({ ok: true, session: toSession(updated), preflight: pre });
}

export async function recording(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const cfg = s3Config(c.env);
  if (!s.recording_path) throw new ApiError(404, "This session has no recording");
  if (!cfg) throw new ApiError(501, "Storage is not configured");
  const head = await s3Request(cfg, "HEAD", s.recording_path);
  if (head.status === 404) throw new ApiError(409, s.status === "live" ? "Still recording" : "The recording is still being finished. Try again in a minute");
  if (!head.ok) throw new ApiError(502, `Storage returned ${head.status}`);
  const url = await presignUrl(cfg, "GET", s.recording_path, 3600);
  if (c.url.searchParams.get("json") === "1") return json({ ok: true, url, filename: `${(s.title || "recording").replace(/[^\w.-]+/g, "_")}.mp4`, sizeBytes: Number(head.headers.get("content-length")) || null });
  return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
}

/** Cron (every minute): start sessions that are due, or tell the app they are due. */
export async function cronTick(env: Env): Promise<{ started: number; notified: number }> {
  const { results } = await env.DB.prepare("SELECT * FROM sessions WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ?").bind(Date.now()).all<SessionRow>();
  let started = 0, notified = 0;
  const origin = await recallOrigin(env);
  for (const s of results) {
    if (s.auto_start === 1 && origin) {
      try { await startCore(env, origin, s.id); started++; }
      catch (e) { await broadcast(env, "session_due", { sessionId: s.id, error: e instanceof Error ? e.message : String(e) }); }
    } else if (s.auto_start === 0) {
      await env.DB.prepare("UPDATE sessions SET auto_start = 2 WHERE id = ?").bind(s.id).run();
      await broadcast(env, "session_due", { sessionId: s.id });
      notified++;
    }
  }
  return { started, notified };
}
