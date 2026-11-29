// LiveKit webhooks (set the URL in LiveKit Cloud > Settings > Webhooks): participant and egress events.
import { broadcast } from "./hub.ts";
import { ApiError, json } from "./http.ts";
import type { Ctx } from "./http.ts";
import { hs256Verify } from "./jwt.ts";
import { refreshLive } from "./streaming.ts";
import type { SessionRow } from "./sessions.ts";

async function sha256B64(body: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  let bin = "";
  for (const b of d) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function livekitWebhook(c: Ctx): Promise<Response> {
  const raw = await c.req.text();
  const token = (c.req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const claims = token ? await hs256Verify(c.env.LIVEKIT_API_SECRET, token) : null;
  if (!claims || claims.iss !== c.env.LIVEKIT_API_KEY || claims.sha256 !== (await sha256B64(raw))) throw new ApiError(401, "Bad webhook signature");
  let ev: any;
  try { ev = JSON.parse(raw); } catch { throw new ApiError(400, "Bad JSON"); }
  const room = ev.room?.name as string | undefined;
  const session = room ? await c.env.DB.prepare("SELECT * FROM sessions WHERE room_name = ?").bind(room).first<SessionRow>() : null;
  if (!session) return json({ ok: true, ignored: true });
  const p = ev.participant;
  if (ev.event === "participant_joined" && p && !String(p.identity).startsWith("EG_")) {
    await broadcast(c.env, "participant_joined", { sessionId: session.id, identity: p.identity, name: p.name });
  } else if (ev.event === "participant_left" && p && !String(p.identity).startsWith("EG_")) {
    await broadcast(c.env, "participant_left", { sessionId: session.id, identity: p.identity, name: p.name });
  } else if (ev.event === "egress_started" || ev.event === "egress_updated" || ev.event === "egress_ended") {
    await refreshLive(c.env, session);
    await broadcast(c.env, "egress_status", { sessionId: session.id, status: String(ev.egressInfo?.status ?? ev.event) });
  }
  return json({ ok: true });
}
