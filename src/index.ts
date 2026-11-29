import { addCustomRtmp, deleteAccount, listAccounts, oauthCallback, oauthStart } from "./accounts.ts";
import { createImageAsset, deleteAsset, getBlob, listAssets, videoComplete, videoInit, videoUploadStatus } from "./assets.ts";
import { changePassword, login, me, requireAdmin, setup } from "./auth.ts";
import { ChatHub, chatStart, chatStatus, chatStop, hideComment, listChat, showComment } from "./chat.ts";
import { adminAvatar, approveRequest, createInvite, guestAvatar, guestChat, guestStatus, join, joinInfo, listInvites, listRequests, listSessionParticipants, participantAction, rejectRequest, renameParticipant, revokeInvite } from "./guests.ts";
import { applyPreset, createPreset, deletePreset, listPresets, mediaControl, mediaPlay, mediaStop, panic } from "./live.ts";
import { cronTick, deleteDestination, destinationControl, liveStatus, listDestinations, preflight, recording, scheduleSession, startSession, stopSession, upsertDestination } from "./streaming.ts";
import { livekitWebhook } from "./webhooks.ts";
import { egressList, egressStart, egressStop, status } from "./diagnostics.ts";
import { missingConfig } from "./env.ts";
import type { Env } from "./env.ts";
import { AdminHub } from "./hub.ts";
import { ApiError, errorResponse, json, Router } from "./http.ts";
import { createSession, deleteSession, getScene, getSession, listSessions, patchScene, patchSession, putScene, sessionToken } from "./sessions.ts";

export { AdminHub, ChatHub };

/**
 * Serves public/guest.html at /join/CODE without changing the address bar.
 * Cloudflare static assets redirect "/guest.html" to "/guest"; following that redirect here keeps the
 * invite code in the URL, which the page needs.
 */
async function guestPage(env: Env, url: URL): Promise<Response> {
  let path = "/guest.html";
  for (let i = 0; i < 3; i++) {
    const r = await env.ASSETS.fetch(new Request(new URL(path, url)));
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("Location");
      if (!loc) return r;
      path = new URL(loc, url).pathname;
      continue;
    }
    return r;
  }
  throw new ApiError(500, "Could not load the guest page");
}

const router = new Router()
  .add("GET", "/api/health", async ({ env }) => {
    const missing = missingConfig(env);
    return json({ ok: missing.length === 0, service: "live-studio", time: new Date().toISOString(), missingConfig: missing });
  }, { auth: "public" })
  // auth
  .add("POST", "/api/auth/setup", setup, { auth: "public" })
  .add("POST", "/api/auth/login", login, { auth: "public" })
  .add("GET", "/api/auth/me", me)
  .add("POST", "/api/auth/change-password", changePassword)
  // sessions
  .add("POST", "/api/sessions", createSession)
  .add("GET", "/api/sessions", listSessions)
  .add("GET", "/api/sessions/:id", getSession)
  .add("PATCH", "/api/sessions/:id", patchSession)
  .add("DELETE", "/api/sessions/:id", deleteSession)
  .add("POST", "/api/sessions/:id/token", sessionToken)
  // scene state
  .add("GET", "/api/sessions/:id/scene", getScene)
  .add("PATCH", "/api/sessions/:id/scene", patchScene)
  .add("PUT", "/api/sessions/:id/scene", putScene)
  // accounts
  .add("GET", "/api/accounts", listAccounts)
  .add("POST", "/api/accounts/custom-rtmp", addCustomRtmp)
  .add("DELETE", "/api/accounts/:id", deleteAccount)
  .add("GET", "/api/oauth/:platform/start", oauthStart)
  .add("GET", "/api/oauth/:platform/callback", oauthCallback, { auth: "public" })
  // destinations, start/stop, scheduling
  .add("GET", "/api/sessions/:id/destinations", listDestinations)
  .add("POST", "/api/sessions/:id/destinations", upsertDestination)
  .add("DELETE", "/api/sessions/:id/destinations/:did", deleteDestination)
  .add("POST", "/api/sessions/:id/destinations/:did/:action", destinationControl)
  .add("POST", "/api/sessions/:id/preflight", preflight)
  .add("POST", "/api/sessions/:id/start", startSession)
  .add("POST", "/api/sessions/:id/stop", stopSession)
  .add("POST", "/api/sessions/:id/schedule", scheduleSession)
  .add("GET", "/api/sessions/:id/live", liveStatus)
  .add("GET", "/api/sessions/:id/recording", recording)
  // invites, guests, participants
  .add("POST", "/api/sessions/:id/invites", createInvite)
  .add("GET", "/api/sessions/:id/invites", listInvites)
  .add("DELETE", "/api/invites/:code", revokeInvite)
  .add("GET", "/api/join/:code", joinInfo, { auth: "public" })
  .add("POST", "/api/join/:code", join, { auth: "public" })
  .add("GET", "/api/guest/status", guestStatus, { auth: "public" })
  .add("POST", "/api/guest/avatar", guestAvatar, { auth: "public" })
  .add("GET", "/api/guest/chat", guestChat, { auth: "public" })
  .add("GET", "/api/sessions/:id/requests", listRequests)
  .add("POST", "/api/requests/:id/approve", approveRequest)
  .add("POST", "/api/requests/:id/reject", rejectRequest)
  .add("GET", "/api/sessions/:id/participants", listSessionParticipants)
  .add("POST", "/api/sessions/:id/participants/:pid/:action", participantAction)
  .add("PATCH", "/api/participants/:pid", renameParticipant)
  .add("PATCH", "/api/participants/:pid/avatar", adminAvatar)
  // live controls
  .add("POST", "/api/sessions/:id/presets", createPreset)
  .add("GET", "/api/presets", listPresets)
  .add("DELETE", "/api/presets/:pid", deletePreset)
  .add("POST", "/api/sessions/:id/presets/:pid/apply", applyPreset)
  .add("POST", "/api/sessions/:id/media/play", mediaPlay)
  .add("POST", "/api/sessions/:id/media/control", mediaControl)
  .add("POST", "/api/sessions/:id/media/stop", mediaStop)
  .add("POST", "/api/sessions/:id/panic", panic)
  // chat
  .add("GET", "/api/sessions/:id/chat", listChat)
  .add("GET", "/api/sessions/:id/chat/status", chatStatus)
  .add("POST", "/api/sessions/:id/chat/start", chatStart)
  .add("POST", "/api/sessions/:id/chat/stop", chatStop)
  .add("POST", "/api/sessions/:id/chat/:msgId/show", showComment)
  .add("POST", "/api/sessions/:id/chat/:msgId/hide", hideComment)
  // assets
  .add("GET", "/api/assets", listAssets)
  .add("POST", "/api/assets", createImageAsset)
  .add("POST", "/api/assets/video/init", videoInit)
  .add("GET", "/api/assets/:id/upload", videoUploadStatus)
  .add("POST", "/api/assets/:id/complete", videoComplete)
  .add("DELETE", "/api/assets/:id", deleteAsset)
  .add("GET", "/api/blob/:id", getBlob, { auth: "public" })
  // LiveKit webhooks
  .add("POST", "/api/livekit/webhook", livekitWebhook, { auth: "public" })
  // admin realtime
  .add("GET", "/api/admin/ws", async ({ req, env }) => {
    if (req.headers.get("Upgrade") !== "websocket") throw new ApiError(426, "Expected a WebSocket upgrade");
    return env.ADMIN_HUB.get(env.ADMIN_HUB.idFromName("hub")).fetch(req);
  }, { allowQueryToken: true })
  // diagnostics
  .add("GET", "/api/status", status)
  .add("POST", "/api/egress-test/start", egressStart)
  .add("POST", "/api/egress-test/stop", egressStop)
  .add("GET", "/api/egress-test/list", egressList);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (/^\/join\/[A-Za-z0-9]+\/?$/.test(url.pathname)) return guestPage(env, url); // guest join page
      if (!url.pathname.startsWith("/api/")) throw new ApiError(404, "Not found");
      const m = router.match(req.method, url.pathname);
      if (!m) throw new ApiError(404, "Not found");
      if (m.methodNotAllowed) throw new ApiError(405, "Method not allowed");
      if (url.pathname !== "/api/health") {
        // Also guards the public setup/login routes: an empty ADMIN_TOKEN must never open setup.
        const missing = missingConfig(env);
        if (missing.length) throw new ApiError(500, `Server is missing secrets: ${missing.join(", ")}`);
      }
      if (m.auth === "admin") await requireAdmin(env, req, m.allowQueryToken);
      return await m.handler({ req, env, url, params: m.params });
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e);
      console.error("unhandled error", e);
      return errorResponse(new ApiError(500, "Internal error"));
    }
  },
  /** Cron trigger (every minute): start or announce scheduled sessions. */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    try { await cronTick(env); } catch (e) { console.error("cron failed", e); }
  },
} satisfies ExportedHandler<Env>;
