import type { Ctx } from "./http.ts";
import { ApiError, json, readJson } from "./http.ts";
import { LiveKitError, twirp } from "./livekit.ts";

async function timed<T>(fn: () => Promise<T>) {
  const t = Date.now();
  try {
    const value = await fn();
    return { ok: true as const, ms: Date.now() - t, value };
  } catch (e) {
    return { ok: false as const, ms: Date.now() - t, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Checks your LiveKit keys and URL against the rooms, egress and ingress APIs. */
export async function status(c: Ctx): Promise<Response> {
  const [rooms, egress, ingress] = await Promise.all([
    timed(() => twirp(c.env, "RoomService", "ListRooms", { roomList: true })),
    timed(() => twirp(c.env, "Egress", "ListEgress", { roomRecord: true })),
    timed(() => twirp(c.env, "Ingress", "ListIngress", { ingressAdmin: true })),
  ]);
  const strip = (r: typeof rooms) => (r.ok ? { ok: true, ms: r.ms } : r);
  return json({
    ok: rooms.ok && egress.ok && ingress.ok,
    livekitUrl: c.env.LIVEKIT_URL,
    checks: { rooms: strip(rooms), egress: strip(egress), ingress: strip(ingress) },
    activeRooms: rooms.ok ? (rooms.value.rooms ?? []).length : null,
    activeEgress: egress.ok ? (egress.value.items ?? []).length : null,
  });
}

function lkFail(e: unknown): never {
  if (e instanceof LiveKitError) throw new ApiError(502, e.message);
  throw e;
}

// Temporary egress test endpoints (replaced by real start/stop in the Overlay + Egress milestone).
export async function egressStart(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  if (typeof b.room !== "string" || typeof b.rtmpUrl !== "string") throw new ApiError(400, "Body must be JSON: {room, rtmpUrl, layout?, preset?}");
  if (!/^rtmps?:\/\/\S+$/.test(b.rtmpUrl)) throw new ApiError(400, "rtmpUrl must start with rtmp:// or rtmps://");
  try {
    const info = await twirp(c.env, "Egress", "StartRoomCompositeEgress", { roomRecord: true }, {
      room_name: b.room,
      layout: typeof b.layout === "string" ? b.layout : "speaker",
      preset: typeof b.preset === "string" ? b.preset : "H264_720P_30",
      stream_outputs: [{ protocol: "RTMP", urls: [b.rtmpUrl] }],
    });
    return json({ ok: true, egressId: info.egress_id ?? info.egressId, status: info.status });
  } catch (e) { return lkFail(e); }
}

export async function egressStop(c: Ctx): Promise<Response> {
  const b = await readJson(c.req);
  if (typeof b.egressId !== "string") throw new ApiError(400, "Body must be JSON: {egressId}");
  try {
    const info = await twirp(c.env, "Egress", "StopEgress", { roomRecord: true }, { egress_id: b.egressId });
    return json({ ok: true, status: info.status });
  } catch (e) { return lkFail(e); }
}

export async function egressList(c: Ctx): Promise<Response> {
  try {
    const r = await twirp(c.env, "Egress", "ListEgress", { roomRecord: true });
    const items = (r.items ?? []).map((i: any) => ({
      egressId: i.egress_id ?? i.egressId, room: i.room_name ?? i.roomName, status: i.status, error: i.error || undefined,
    }));
    return json({ ok: true, items });
  } catch (e) { return lkFail(e); }
}
