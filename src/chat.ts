// Unified chat: storage, show/hide on screen, and the ChatHub Durable Object that keeps
// Twitch (anonymous IRC read) and YouTube (liveChat polling) connectors running.
import { getAccessToken, loadAccount } from "./accounts.ts";
import type { Env } from "./env.ts";
import { broadcast } from "./hub.ts";
import { ApiError, json, newId, readJson } from "./http.ts";
import type { Ctx } from "./http.ts";
import { loadRow, updateScene } from "./sessions.ts";

export interface ChatMsg { sessionId: string; platform: string; accountId?: string | null; extId?: string | null; author: string; avatarUrl?: string | null; text: string; ts: number }

export async function insertChat(env: Env, m: ChatMsg): Promise<boolean> {
  const id = newId();
  const r = await env.DB.prepare("INSERT OR IGNORE INTO chat_messages (id, session_id, platform, account_id, ext_id, author, avatar_url, text, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, m.sessionId, m.platform, m.accountId ?? null, m.extId ?? null, m.author.slice(0, 100), m.avatarUrl ?? null, m.text.slice(0, 1000), m.ts).run();
  if (r.meta.changes !== 1) return false;
  await broadcast(env, "chat_message", { sessionId: m.sessionId, message: { id, platform: m.platform, author: m.author, avatarUrl: m.avatarUrl ?? null, text: m.text.slice(0, 1000), ts: m.ts } });
  return true;
}

// ---------- parsers (unit tested) ----------

export type IrcEvent = { type: "ping"; payload: string } | { type: "message"; id: string; author: string; text: string; ts: number } | null;

export function parseIrcLine(line: string, now = Date.now()): IrcEvent {
  if (line.startsWith("PING")) return { type: "ping", payload: line.slice(5) || ":tmi.twitch.tv" };
  let rest = line;
  const tags: Record<string, string> = {};
  if (rest.startsWith("@")) {
    const sp = rest.indexOf(" ");
    for (const kv of rest.slice(1, sp).split(";")) { const i = kv.indexOf("="); if (i > 0) tags[kv.slice(0, i)] = kv.slice(i + 1); }
    rest = rest.slice(sp + 1);
  }
  const m = /^:([^!\s]+)![^\s]+ PRIVMSG #\S+ :(.*)$/.exec(rest);
  if (!m) return null;
  let text = m[2]!;
  const action = /^\u0001ACTION (.*)\u0001$/.exec(text);
  if (action) text = action[1]!;
  const display = (tags["display-name"] ?? "").replace(/\\s/g, " ") || m[1]!;
  return { type: "message", id: tags.id ?? `${m[1]}-${now}`, author: display, text, ts: Number(tags["tmi-sent-ts"]) || now };
}

export function parseYouTubeChat(data: any): { messages: { extId: string; author: string; avatarUrl: string | null; text: string; ts: number }[]; nextPageToken?: string; pollMs: number } {
  const messages = [];
  for (const it of data?.items ?? []) {
    const text = it?.snippet?.displayMessage;
    if (typeof text !== "string" || !text) continue;
    messages.push({
      extId: String(it.id), author: it.authorDetails?.displayName ?? "viewer", avatarUrl: it.authorDetails?.profileImageUrl ?? null,
      text, ts: Date.parse(it.snippet?.publishedAt ?? "") || Date.now(),
    });
  }
  return { messages, nextPageToken: data?.nextPageToken, pollMs: Math.max(Number(data?.pollingIntervalMillis) || 5000, 3000) };
}

// ---------- ChatHub Durable Object ----------

export interface Connector {
  key: string; sessionId: string; destId: string; platform: "youtube" | "twitch"; accountId: string;
  channel?: string; chatId?: string; pageToken?: string; nextPollAt?: number; attempts: number; lastError?: string; lastOkAt?: number;
}

export class ChatHub {
  ctx: DurableObjectState;
  env: Env;
  sockets = new Map<string, WebSocket>();

  constructor(ctx: DurableObjectState, env: Env) { this.ctx = ctx; this.env = env; }

  private async load(): Promise<Record<string, Connector>> { return ((await this.ctx.storage.get("connectors")) as Record<string, Connector>) ?? {}; }
  private async save(c: Record<string, Connector>) { await this.ctx.storage.put("connectors", c); }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = req.method === "POST" ? ((await req.json()) as any) : {};
    const all = await this.load();
    if (path === "/start") {
      const c: Connector = { key: `${body.sessionId}:${body.destId}`, sessionId: body.sessionId, destId: body.destId, platform: body.platform, accountId: body.accountId, channel: body.channel, chatId: body.chatId, attempts: 0 };
      all[c.key] = c;
      await this.save(all);
      await this.ctx.storage.setAlarm(Date.now() + 200);
    } else if (path === "/stop") {
      for (const k of Object.keys(all)) if (all[k]!.sessionId === body.sessionId) { this.sockets.get(k)?.close(1000, "stopped"); this.sockets.delete(k); delete all[k]; }
      await this.save(all);
    }
    return new Response(JSON.stringify({ connectors: Object.values(all).map((c) => ({ key: c.key, sessionId: c.sessionId, platform: c.platform, lastError: c.lastError, lastOkAt: c.lastOkAt, attempts: c.attempts })) }), { headers: { "Content-Type": "application/json" } });
  }

  async alarm(): Promise<void> {
    const all = await this.load();
    let next = Infinity;
    for (const c of Object.values(all)) {
      try {
        if (c.platform === "twitch") await this.ensureTwitch(c);
        else await this.pollYouTube(c);
        c.lastOkAt = Date.now();
      } catch (e) {
        c.attempts++;
        c.lastError = e instanceof Error ? e.message : String(e);
        c.nextPollAt = Date.now() + Math.min(60_000, 3000 * 2 ** Math.min(c.attempts, 5));
        if (c.lastError.includes("liveChatEnded") || c.lastError.includes("liveChatNotFound")) { delete all[c.key]; continue; }
      }
      next = Math.min(next, c.platform === "twitch" ? Date.now() + 20_000 : (c.nextPollAt ?? Date.now() + 5000));
    }
    await this.save(all);
    if (next !== Infinity) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  private async ensureTwitch(c: Connector): Promise<void> {
    const existing = this.sockets.get(c.key);
    if (existing && existing.readyState === 1) return;
    if (!c.channel) throw new Error("No Twitch channel");
    const resp = await fetch("https://irc-ws.chat.twitch.tv/", { headers: { Upgrade: "websocket" } });
    const ws = (resp as any).webSocket as WebSocket | undefined;
    if (!ws) throw new Error("Twitch chat refused the connection");
    (ws as any).accept();
    ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
    ws.send("PASS SCHMOOPIIE");
    ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 89999)}`);
    ws.send(`JOIN #${c.channel.toLowerCase()}`);
    ws.addEventListener("message", (ev: MessageEvent) => {
      for (const line of String(ev.data).split("\r\n")) {
        const e = line ? parseIrcLine(line) : null;
        if (!e) continue;
        if (e.type === "ping") ws.send(`PONG ${e.payload}`);
        else void insertChat(this.env, { sessionId: c.sessionId, platform: "twitch", accountId: c.accountId, extId: e.id, author: e.author, text: e.text, ts: e.ts });
      }
    });
    const drop = () => { if (this.sockets.get(c.key) === ws) this.sockets.delete(c.key); };
    ws.addEventListener("close", drop);
    ws.addEventListener("error", drop);
    this.sockets.set(c.key, ws);
    c.attempts = 0; c.lastError = undefined;
  }

  private async pollYouTube(c: Connector): Promise<void> {
    if (c.nextPollAt && c.nextPollAt > Date.now()) return;
    if (!c.chatId) throw new Error("No YouTube live chat id");
    const token = await getAccessToken(this.env, await loadAccount(this.env, c.accountId));
    const url = `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(c.chatId)}&part=snippet,authorDetails${c.pageToken ? `&pageToken=${encodeURIComponent(c.pageToken)}` : ""}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`YouTube chat: ${data?.error?.errors?.[0]?.reason ?? ""} ${data?.error?.message ?? res.status}`);
    const p = parseYouTubeChat(data);
    for (const m of p.messages) await insertChat(this.env, { sessionId: c.sessionId, platform: "youtube", accountId: c.accountId, ...m });
    c.pageToken = p.nextPageToken; c.nextPollAt = Date.now() + p.pollMs; c.attempts = 0; c.lastError = undefined;
  }
}

// ---------- helpers used by streaming + routes ----------

const hub = (env: Env) => env.CHAT_HUB.get(env.CHAT_HUB.idFromName("chat"));
export async function chatHubCall(env: Env, path: "/start" | "/stop" | "/status", body: unknown = {}): Promise<any> {
  try {
    const r = await hub(env).fetch(`https://chat${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) {
    console.error("chat hub call failed", e);
    return null;
  }
}

export async function startChatForSession(env: Env, sessionId: string): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT d.id AS did, d.chat_id, a.id AS aid, a.platform, a.login FROM session_destinations d JOIN accounts a ON a.id = d.account_id WHERE d.session_id = ? AND d.enabled = 1",
  ).bind(sessionId).all<{ did: string; chat_id: string | null; aid: string; platform: string; login: string | null }>();
  let n = 0;
  for (const r of results) {
    if (r.platform === "youtube" && r.chat_id) { await chatHubCall(env, "/start", { sessionId, destId: r.did, platform: "youtube", accountId: r.aid, chatId: r.chat_id }); n++; }
    if (r.platform === "twitch" && r.login) { await chatHubCall(env, "/start", { sessionId, destId: r.did, platform: "twitch", accountId: r.aid, channel: r.login }); n++; }
  }
  return n;
}

// ---------- HTTP handlers ----------

export async function listChat(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const after = Number(c.url.searchParams.get("after")) || 0;
  const limit = Math.min(Math.max(Number(c.url.searchParams.get("limit")) || 100, 1), 300);
  const { results } = await c.env.DB.prepare("SELECT id, platform, author, avatar_url, text, ts, hidden, pinned FROM chat_messages WHERE session_id = ? AND ts > ? ORDER BY ts ASC LIMIT ?")
    .bind(s.id, after, limit).all<any>();
  return json({ ok: true, messages: results.map((m) => ({ id: m.id, platform: m.platform, author: m.author, avatarUrl: m.avatar_url, text: m.text, ts: m.ts, hidden: !!m.hidden, pinned: !!m.pinned })) });
}

export async function showComment(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const m = await c.env.DB.prepare("SELECT * FROM chat_messages WHERE id = ? AND session_id = ?").bind(c.params.msgId!, s.id).first<any>();
  if (!m) throw new ApiError(404, "Comment not found");
  const b = await readJson(c.req, true);
  const style = typeof b.style === "string" ? b.style : "card";
  const comment: Record<string, unknown> = { id: m.id, platform: m.platform, author: m.author, text: m.text, style };
  if (typeof m.avatar_url === "string" && m.avatar_url.startsWith("https://")) comment.avatarUrl = m.avatar_url;
  if (b.hideAfterSec !== undefined) comment.hideAfterSec = b.hideAfterSec;
  const r = await updateScene(c.env, s.id, "patch", { commentOnScreen: comment });
  return json({ ok: true, version: r.version, sceneSync: r.sceneSync });
}

export async function hideComment(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const r = await updateScene(c.env, s.id, "patch", { commentOnScreen: null });
  return json({ ok: true, version: r.version });
}

export async function chatStart(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  return json({ ok: true, started: await startChatForSession(c.env, s.id) });
}
export async function chatStop(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  await chatHubCall(c.env, "/stop", { sessionId: s.id });
  return json({ ok: true });
}
export async function chatStatus(c: Ctx): Promise<Response> {
  const s = await loadRow(c.env, c.params.id!);
  const r = await chatHubCall(c.env, "/status");
  return json({ ok: true, connectors: (r?.connectors ?? []).filter((x: any) => x.sessionId === s.id) });
}
