// AdminHub: one Durable Object that holds every connected admin WebSocket (hibernation API)
// and fans events out to them. The Worker pushes events with POST https://hub/broadcast.
import type { Env } from "./env.ts";

export interface HubEvent {
  type: string;
  ts: number;
  data: unknown;
}

export class AdminHub {
  ctx: DurableObjectState;

  constructor(ctx: DurableObjectState, _env: Env) {
    this.ctx = ctx;
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      // Plain-text "ping" is answered by the runtime without waking the object.
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/broadcast") {
      const event = (await req.json()) as HubEvent;
      return new Response(JSON.stringify({ delivered: this.send(event) }), { headers: { "Content-Type": "application/json" } });
    }
    if (req.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello", ts: Date.now(), data: { connected: this.ctx.getWebSockets().length } }));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Expected a WebSocket upgrade or POST /broadcast", { status: 426 });
  }

  /** Returns how many sockets the event was delivered to. */
  send(event: HubEvent): number {
    const msg = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
        delivered++;
      } catch {
        /* socket is closing; the runtime will call webSocketClose */
      }
    }
    return delivered;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    try {
      const m = JSON.parse(message);
      if (m && m.type === "ping") ws.send(JSON.stringify({ type: "pong", ts: Date.now(), data: null }));
    } catch {
      /* ignore non-JSON messages */
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing"); } catch { /* already closed */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, "error"); } catch { /* already closed */ }
  }
}

/** Push an event to every connected admin app. Never throws. */
export async function broadcast(env: Env, type: string, data: unknown): Promise<void> {
  try {
    const stub = env.ADMIN_HUB.get(env.ADMIN_HUB.idFromName("hub"));
    await stub.fetch("https://hub/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, ts: Date.now(), data } satisfies HubEvent),
    });
  } catch (e) {
    console.error("broadcast failed", e);
  }
}
