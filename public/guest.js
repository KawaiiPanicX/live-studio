// Live Studio guest page: join with an invite link from any browser, no account needed.
(function () {
  "use strict";
  var LK = window.LivekitClient;
  var $ = function (id) { return document.getElementById(id); };
  var code = (location.pathname.match(/\/join\/([A-Za-z0-9]+)/) || [])[1] || "";
  var profile = loadProfile();
  var info = null, session = null, room = null, token = "", pollTimer = null, chatTimer = null, lastChat = 0, previewStream = null, wantCam = true, wantMic = true, left = false;

  function loadProfile() {
    try { var p = JSON.parse(localStorage.getItem("studio_guest") || "{}"); if (p.deviceId) return p; } catch (e) { /* ignore */ }
    var id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/[^\w-]/g, "").slice(0, 36);
    return { deviceId: id, name: "", avatar: "" };
  }
  function saveProfile() { try { localStorage.setItem("studio_guest", JSON.stringify(profile)); } catch (e) { /* private mode */ } }

  function show(id) { ["loading", "invalid", "details", "lobby", "wait", "live", "ended"].forEach(function (s) { $(s).classList.toggle("hidden", s !== id); }); }
  function toast(msg, ms) { var t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(toast.t); toast.t = setTimeout(function () { t.classList.add("hidden"); }, ms || 4000); }
  function end(title, msg) { left = true; clearInterval(pollTimer); clearInterval(chatTimer); stopPreview(); if (room) { try { room.disconnect(); } catch (e) { /* ignore */ } } $("endedTitle").textContent = title; $("endedMsg").textContent = msg; show("ended"); }

  function api(method, path, body, bearer) {
    return fetch(path, { method: method, headers: Object.assign({ "Content-Type": "application/json" }, bearer ? { Authorization: "Bearer " + bearer } : {}), body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: "HTTP " + r.status }; }).then(function (d) { d.httpStatus = r.status; return d; }); });
  }

  // ---------- step 1: invite + details ----------
  if (!code) { $("invalidMsg").textContent = "This invite link is incomplete. Ask the host to send it again."; show("invalid"); return; }
  api("GET", "/api/join/" + code).then(function (d) {
    if (!d.valid) { $("invalidMsg").textContent = d.reason || d.error || "This invite is not valid."; show("invalid"); return; }
    info = d;
    $("title").textContent = d.title || "Join the stream";
    $("kindMsg").textContent = d.type === "request" ? "The host will approve you before you go live." : "You will join the stream backstage; the host brings you on screen.";
    $("name").value = profile.name || "";
    if (profile.avatar) { $("avatarImg").src = profile.avatar; $("avatarImg").classList.remove("hidden"); }
    show("details");
  }).catch(function () { $("invalidMsg").textContent = "Could not reach the server."; show("invalid"); });

  function resizeAvatar(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var c = document.createElement("canvas"), s = 256; c.width = s; c.height = s;
        var side = Math.min(img.width, img.height), sx = (img.width - side) / 2, sy = (img.height - side) / 2;
        c.getContext("2d").drawImage(img, sx, sy, side, side, 0, 0, s, s);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL("image/jpeg", 0.85));
      };
      img.onerror = function () { reject(new Error("That file is not an image")); };
      img.src = url;
    });
  }
  $("avatarFile").onchange = function () {
    var f = this.files && this.files[0]; if (!f) return;
    resizeAvatar(f).then(function (data) { profile.avatar = data; $("avatarImg").src = data; $("avatarImg").classList.remove("hidden"); saveProfile(); }).catch(function (e) { toast(e.message); });
  };
  $("toLobby").onclick = function () {
    var n = $("name").value.trim();
    if (!n) { toast("Please enter your name"); return; }
    profile.name = n; saveProfile(); show("lobby"); startPreview();
  };

  // ---------- step 2: lobby ----------
  function stopPreview() { if (previewStream) { previewStream.getTracks().forEach(function (t) { t.stop(); }); previewStream = null; } }
  function fillDevices() {
    navigator.mediaDevices.enumerateDevices().then(function (list) {
      function fill(sel, kind) { var s = $(sel), cur = s.value; s.innerHTML = ""; list.filter(function (d) { return d.kind === kind; }).forEach(function (d, i) { var o = document.createElement("option"); o.value = d.deviceId; o.textContent = d.label || (kind === "videoinput" ? "Camera " : "Microphone ") + (i + 1); s.appendChild(o); }); if (cur) s.value = cur; }
      fill("camSel", "videoinput"); fill("micSel", "audioinput");
    });
  }
  function startPreview() {
    stopPreview();
    navigator.mediaDevices.getUserMedia({ video: $("camSel").value ? { deviceId: { exact: $("camSel").value } } : true, audio: $("micSel").value ? { deviceId: { exact: $("micSel").value } } : true })
      .then(function (s) { previewStream = s; $("preview").srcObject = s; $("lobbyErr").textContent = ""; fillDevices(); })
      .catch(function () { $("lobbyErr").textContent = "Allow camera and microphone access in your browser to join. You can also join without them."; });
  }
  $("camSel").onchange = startPreview; $("micSel").onchange = startPreview;
  $("camBtn").onclick = function () { wantCam = !wantCam; this.textContent = wantCam ? "Camera on" : "Camera off"; if (previewStream) previewStream.getVideoTracks().forEach(function (t) { t.enabled = wantCam; }); };
  $("micBtn").onclick = function () { wantMic = !wantMic; this.textContent = wantMic ? "Mic on" : "Mic off"; if (previewStream) previewStream.getAudioTracks().forEach(function (t) { t.enabled = wantMic; }); };

  $("joinBtn").onclick = function () {
    var btn = this; btn.disabled = true; $("lobbyErr").textContent = "";
    var camId = $("camSel").value, micId = $("micSel").value;
    stopPreview();
    api("POST", "/api/join/" + code, { name: profile.name, deviceId: profile.deviceId, avatarDataUrl: profile.avatar || undefined }).then(function (d) {
      if (!d.token) { btn.disabled = false; $("lobbyErr").textContent = d.error || "Could not join."; startPreview(); return; }
      session = d; token = d.token;
      return connect(d.url, d.token).then(function () {
        window.__devices = { cam: camId, mic: micId };
        if (d.status === "approved") goLive(); else waitForApproval();
      });
    }).catch(function (e) { btn.disabled = false; $("lobbyErr").textContent = "Could not connect: " + (e && e.message ? e.message : e); startPreview(); });
  };

  // ---------- LiveKit ----------
  function connect(url, tok) {
    var E = LK.RoomEvent;
    room = new LK.Room({ adaptiveStream: true, dynacast: true });
    [E.ParticipantConnected, E.ParticipantDisconnected, E.TrackSubscribed, E.TrackUnsubscribed, E.TrackMuted, E.TrackUnmuted, E.LocalTrackPublished, E.LocalTrackUnpublished].forEach(function (ev) { room.on(ev, renderRemotes); });
    room.on(E.RoomMetadataChanged, updateBadge);
    room.on(E.ParticipantPermissionsChanged, function (prev, p) { if (p === room.localParticipant && p.permissions && p.permissions.canPublish && !$("wait").classList.contains("hidden")) goLive(); });
    room.on(E.DataReceived, onData);
    room.on(E.Disconnected, function (reason) {
      if (left) return;
      var R = LK.DisconnectReason || {};
      if (reason === R.PARTICIPANT_REMOVED) end("You were removed", "The host removed you from the stream.");
      else if (reason === R.ROOM_DELETED) end("The stream has ended", "Thanks for joining!");
      else api("GET", "/api/guest/status", null, token).then(function (d) { end(d.httpStatus === 410 ? "The stream has ended" : "Disconnected", d.error || "You were disconnected. Open the link again to rejoin."); });
    });
    return room.connect(url, tok);
  }

  function waitForApproval() {
    show("wait");
    var upgradeTries = 0;
    pollTimer = setInterval(function () {
      api("GET", "/api/guest/status", null, token).then(function (d) {
        if (d.httpStatus === 410) { end("Cannot join", d.error || "The stream ended."); return; }
        if (d.requestStatus === "rejected") { end("Not approved", "The host did not let you in this time."); return; }
        if (d.requestStatus === "approved" && d.token && !(room.localParticipant.permissions && room.localParticipant.permissions.canPublish)) {
          if (++upgradeTries >= 2) { // permission update never arrived: reconnect with the publishing token
            clearInterval(pollTimer); token = d.token;
            room.disconnect().then(function () { return connect(session.url, d.token); }).then(goLive);
          }
        }
      });
    }, 2000);
  }

  function goLive() {
    clearInterval(pollTimer); pollTimer = null; show("live");
    $("liveTitle").textContent = session.title || "Live";
    var dev = window.__devices || {};
    room.localParticipant.setMicrophoneEnabled(wantMic, dev.mic ? { deviceId: dev.mic } : undefined).catch(function () { toast("Microphone unavailable"); });
    room.localParticipant.setCameraEnabled(wantCam, dev.cam ? { deviceId: dev.cam } : undefined).then(attachSelf).catch(function () { toast("Camera unavailable"); });
    updateBadge(); renderRemotes(); startChat();
  }

  function attachSelf() {
    var pub = room.localParticipant.getTrackPublication(LK.Track.Source.Camera);
    if (pub && pub.track) pub.track.attach($("self"));
  }

  function updateBadge() {
    var hidden = false;
    try { hidden = (JSON.parse(room.metadata || "{}").hiddenFromScreen || []).indexOf(room.localParticipant.identity) >= 0; } catch (e) { /* ignore */ }
    $("badge").textContent = hidden ? "Backstage" : "On air"; $("badge").className = "badge " + (hidden ? "back" : "air");
    $("badgeHint").textContent = hidden ? "You are connected. The host will bring you on screen." : "You are live on the stream.";
  }

  var remoteEls = {};
  function renderRemotes() {
    if (!room || $("live").classList.contains("hidden")) return;
    var box = $("remotes"), seen = {};
    room.remoteParticipants.forEach(function (p) {
      if (/^(EG_|preview)/.test(p.identity)) return;
      seen[p.identity] = true;
      var cam = p.getTrackPublication(LK.Track.Source.Camera), mic = p.getTrackPublication(LK.Track.Source.Microphone);
      var v = remoteEls[p.identity];
      if (!v) { v = remoteEls[p.identity] = document.createElement("video"); v.autoplay = true; v.playsInline = true; v.muted = true; v.title = p.name || p.identity; box.appendChild(v); }
      if (cam && cam.track) cam.track.attach(v);
      if (mic && mic.track && !v.__audio) { v.__audio = mic.track.attach(); v.__audio.style.display = "none"; document.body.appendChild(v.__audio); }
    });
    Object.keys(remoteEls).forEach(function (id) { if (!seen[id]) { if (remoteEls[id].__audio) remoteEls[id].__audio.remove(); remoteEls[id].remove(); delete remoteEls[id]; } });
  }

  function onData(payload, participant, kind, topic) {
    var m; try { m = JSON.parse(new TextDecoder().decode(payload)); } catch (e) { return; }
    if (m.action === "camera_muted_by_admin") { room.localParticipant.setCameraEnabled(false); toast("The host turned off your camera"); }
    else if (m.action === "mic_muted_by_admin") { room.localParticipant.setMicrophoneEnabled(false); toast("The host muted your microphone"); }
    else if (m.action === "unmute_allowed") toast("The host says you can turn your mic and camera on now.", 8000);
  }

  $("mic").onclick = function () { var on = !room.localParticipant.isMicrophoneEnabled; room.localParticipant.setMicrophoneEnabled(on); this.classList.toggle("sec", !on); this.textContent = on ? "Mic on" : "Mic off"; };
  $("cam").onclick = function () { var on = !room.localParticipant.isCameraEnabled; room.localParticipant.setCameraEnabled(on).then(function () { if (on) attachSelf(); }); this.textContent = on ? "Camera on" : "Camera off"; };
  $("flip").onclick = function () {
    navigator.mediaDevices.enumerateDevices().then(function (list) {
      var cams = list.filter(function (d) { return d.kind === "videoinput"; });
      if (cams.length < 2) { toast("No other camera found"); return; }
      var cur = room.getActiveDevice ? room.getActiveDevice("videoinput") : "", i = cams.findIndex(function (d) { return d.deviceId === cur; });
      return room.switchActiveDevice("videoinput", cams[(i + 1) % cams.length].deviceId);
    }).catch(function () { toast("Could not switch camera"); });
  };
  $("hand").onclick = function () {
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ action: "raise_hand", name: profile.name })), { reliable: true, topic: "hand" });
    toast("The host can see your raised hand");
  };
  $("leave").onclick = function () { end("You left", "You can close this page."); };

  // ---------- read-only chat ----------
  function startChat() {
    function poll() {
      api("GET", "/api/guest/chat?after=" + lastChat, null, token).then(function (d) {
        if (!d.messages) return;
        var box = $("chat");
        d.messages.forEach(function (m) { lastChat = Math.max(lastChat, m.ts); var row = document.createElement("div"), b = document.createElement("b"); b.textContent = m.author + ": "; row.appendChild(b); row.appendChild(document.createTextNode(m.text)); box.appendChild(row); });
        while (box.children.length > 50) box.removeChild(box.firstChild);
        if (d.messages.length) box.scrollTop = box.scrollHeight;
      });
    }
    poll(); chatTimer = setInterval(poll, 4000);
  }
})();
