// Live Studio Overlay Page: rendered by LiveKit Egress (headless Chrome) into the stream,
// and by the Android app's WebView as the live preview (?preview=1).
(function () {
  "use strict";
  var W = 1920, H = 1080;
  var L = window.StudioLayout;
  var LK = window.LivekitClient;
  var q = new URLSearchParams(location.search);
  var hp = new URLSearchParams(location.hash.replace(/^#/, ""));
  var param = function (k) { return q.get(k) || hp.get(k) || ""; };
  var wsUrl = param("url"), token = param("token"), preview = param("preview") === "1";

  var stage = document.getElementById("stage");
  var statusEl = document.getElementById("status");
  var mediaEl = document.getElementById("media");
  var marqueeEl = document.getElementById("marquee");
  var wmEl = document.getElementById("wm");
  var lowerEl = document.getElementById("lower");
  var commentEl = document.getElementById("comment");
  var countdownEl = document.getElementById("countdown");

  var scene = { layout: "grid", background: { type: "color", value: "#111" }, showPfpWhenCameraOff: true, showNameTags: true, participantOrder: [], hiddenFromScreen: [],
    marquee: { enabled: false }, watermark: { enabled: false }, media: { state: "none" }, theme: { primary: "#6d4aff", font: "Inter, system-ui, sans-serif" } };
  var room = null, tiles = {}, audioEls = {}, renderQueued = false, readySignalled = false;

  function setStatus(text, force) {
    if (!text) { statusEl.style.display = "none"; return; }
    if (preview || force) { statusEl.textContent = text; statusEl.style.display = "block"; }
  }

  function fitStage() {
    var de = document.documentElement || {};
    var vw = de.clientWidth || window.innerWidth, vh = de.clientHeight || window.innerHeight;
    if (!vw || !vh) return;
    var k = Math.min(vw / W, vh / H);
    stage.style.transform = "scale(" + k + ")";
    stage.style.left = (vw - W * k) / 2 + "px";
    stage.style.top = (vh - H * k) / 2 + "px";
  }
  window.addEventListener("resize", fitStage);
  window.addEventListener("orientationchange", fitStage);
  window.addEventListener("load", fitStage);
  fitStage();
  setTimeout(fitStage, 300); // some WebViews report the final size only after first layout
  setTimeout(fitStage, 1500);

  function parseMeta(s) { try { var m = JSON.parse(s || "{}"); return m && typeof m === "object" ? m : {}; } catch (e) { return {}; } }
  function initials(name) { return (name || "?").trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0).toUpperCase(); }).join("") || "?"; }

  // ---------- scene ----------
  function applyMetadata(raw) {
    if (!raw) return;
    try { var s = JSON.parse(raw); if (s && s.layout) { scene = s; requestRender(); } } catch (e) { /* keep the previous scene */ }
  }

  // ---------- tiles ----------
  function collectTiles() {
    var list = [];
    if (!room) return list;
    room.remoteParticipants.forEach(function (p) {
      if (/^(EG_|preview)/.test(p.identity)) return;
      var meta = parseMeta(p.metadata), role = meta.role || "guest";
      if (role === "preview") return;
      var cam = p.getTrackPublication(LK.Track.Source.Camera);
      var scr = p.getTrackPublication(LK.Track.Source.ScreenShare);
      var camOn = !!(cam && cam.track && !cam.isMuted);
      list.push({ id: p.identity + ":cam", identity: p.identity, kind: "camera", role: role, name: p.name || p.identity, avatar: meta.avatarUrl || "", pub: cam, camOn: camOn });
      if (scr && scr.track) list.push({ id: p.identity + ":screen", identity: p.identity, kind: "screen", role: role, name: (p.name || p.identity) + " (screen)", avatar: "", pub: scr, camOn: true });
    });
    return list;
  }

  function ensureTile(t) {
    var tile = tiles[t.id];
    if (tile) return tile;
    var el = document.createElement("div");
    el.className = "tile";
    el.innerHTML = '<video autoplay playsinline muted></video><div class="pfp"><img alt=""><div class="initials"></div></div><div class="name"></div>';
    stage.appendChild(el);
    tile = { el: el, video: el.querySelector("video"), pfp: el.querySelector(".pfp"), img: el.querySelector("img"), ini: el.querySelector(".initials"), nameEl: el.querySelector(".name"), track: null };
    tile.video.addEventListener("loadedmetadata", requestRender);
    tile.video.addEventListener("resize", requestRender);
    tiles[t.id] = tile;
    return tile;
  }

  function detach(tile) { if (tile.track) { try { tile.track.detach(tile.video); } catch (e) { /* gone */ } tile.track = null; } }

  function renderTiles() {
    var list = collectTiles();
    var visible = list.filter(function (t) { return t.kind !== "camera" || t.camOn || scene.showPfpWhenCameraOff; });
    var rects = L.computeLayout(scene, visible, W, H).rects;
    var byId = {};
    visible.forEach(function (t) { byId[t.id] = t; });

    Object.keys(tiles).forEach(function (id) {
      var tile = tiles[id];
      if (!byId[id]) { detach(tile); tile.el.remove(); delete tiles[id]; }
      else if (!rects[id]) tile.el.classList.remove("on");
    });

    visible.forEach(function (t) {
      var r = rects[t.id];
      if (!r) return;
      var tile = ensureTile(t);
      var s = tile.el.style;
      s.left = r.x + "px"; s.top = r.y + "px"; s.width = r.w + "px"; s.height = r.h + "px"; s.zIndex = String(r.z || 1);
      var fit = r.fit;
      if (t.kind === "camera") {
        var mode = scene.videoFit || "auto";
        if (mode === "fit") fit = "contain";
        else if (mode === "fill") fit = "cover";
        else fit = tile.video.videoWidth && tile.video.videoHeight && tile.video.videoWidth < tile.video.videoHeight ? "contain" : "cover"; // portrait feeds keep their whole picture
      }
      tile.el.classList.toggle("contain", fit === "contain");
      tile.el.classList.add("on");
      tile.nameEl.textContent = t.name;
      tile.nameEl.style.display = scene.showNameTags ? "block" : "none";
      if (t.camOn && t.pub && t.pub.track) {
        if (preview && !tile.lowSet && t.pub.setVideoQuality) { t.pub.setVideoQuality(LK.VideoQuality.LOW); tile.lowSet = true; }
        if (tile.track !== t.pub.track) { detach(tile); t.pub.track.attach(tile.video); tile.track = t.pub.track; }
        tile.video.style.display = "block"; tile.pfp.style.display = "none";
      } else {
        detach(tile);
        tile.video.style.display = "none"; tile.pfp.style.display = "flex";
        if (t.avatar) { if (tile.img.getAttribute("src") !== t.avatar) tile.img.src = t.avatar; tile.img.style.display = "block"; tile.ini.style.display = "none"; }
        else { tile.img.style.display = "none"; tile.ini.style.display = "flex"; tile.ini.textContent = initials(t.name); }
      }
    });
  }

  // Backstage and pending guests must be silent on the program, so audio follows the same rules as video.
  function renderAudio() {
    if (!room || preview) return;
    var hidden = {};
    (scene.hiddenFromScreen || []).forEach(function (id) { hidden[id] = true; });
    var wanted = {};
    room.remoteParticipants.forEach(function (p) {
      if (/^(EG_|preview)/.test(p.identity)) return;
      var role = parseMeta(p.metadata).role || "guest";
      if (role === "pending" || hidden[p.identity]) return;
      [LK.Track.Source.Microphone, LK.Track.Source.ScreenShareAudio].forEach(function (src) {
        var pub = p.getTrackPublication(src);
        if (pub && pub.track && !pub.isMuted) wanted[pub.track.sid] = pub.track;
      });
    });
    Object.keys(audioEls).forEach(function (sid) {
      if (!wanted[sid]) { var a = audioEls[sid]; try { a.track.detach(a.el); } catch (e) { /* gone */ } a.el.remove(); delete audioEls[sid]; }
    });
    Object.keys(wanted).forEach(function (sid) {
      if (audioEls[sid]) return;
      var el = wanted[sid].attach();
      el.style.display = "none";
      document.body.appendChild(el);
      audioEls[sid] = { el: el, track: wanted[sid] };
    });
  }

  // ---------- decorations ----------
  var bgKey = "";
  function renderBackground() {
    var b = scene.background || {}, key = JSON.stringify(b);
    if (key === bgKey) return;
    bgKey = key;
    stage.style.background = b.type === "image" ? "center / cover no-repeat url(" + JSON.stringify(b.value) + ")" : b.value || "#111";
    stage.style.setProperty("--primary", (scene.theme && scene.theme.primary) || "#6d4aff");
    stage.style.fontFamily = (scene.theme && scene.theme.font) || "Inter, system-ui, sans-serif";
  }

  var marqueeKey = "", marqueeAnim = null;
  function renderMarquee() {
    var m = scene.marquee || {};
    var key = JSON.stringify(m) + (m.enabled ? "" : "off");
    if (key === marqueeKey) return;
    marqueeKey = key;
    if (marqueeAnim) { marqueeAnim.cancel(); marqueeAnim = null; }
    if (!m.enabled || !m.text) { marqueeEl.style.display = "none"; return; }
    var text = marqueeEl.querySelector(".text"), bg = marqueeEl.querySelector(".bg");
    marqueeEl.style.display = "block";
    marqueeEl.style.top = m.position === "top" ? "0" : "auto";
    marqueeEl.style.bottom = m.position === "top" ? "auto" : "0";
    marqueeEl.style.height = Math.round(m.size * 1.9) + "px";
    bg.style.background = m.bgColor; bg.style.opacity = String(m.bgOpacity);
    text.textContent = m.text;
    text.style.cssText = "position:relative;display:inline-block;white-space:nowrap;line-height:" + Math.round(m.size * 1.9) + "px;font-size:" + m.size + "px;color:" + m.color + ";font-family:" + m.font + ";font-weight:" + (m.bold ? 700 : 400);
    var w = text.offsetWidth;
    marqueeAnim = text.animate([{ transform: "translateX(" + W + "px)" }, { transform: "translateX(-" + w + "px)" }], { duration: L.marqueeDuration(w, W, m.speed), iterations: Infinity, easing: "linear" });
  }

  function renderWatermark() {
    var w = scene.watermark || {};
    if (!w.enabled || !w.imageUrl) { wmEl.style.display = "none"; return; }
    if (wmEl.getAttribute("src") !== w.imageUrl) wmEl.src = w.imageUrl;
    wmEl.style.cssText = "display:block;left:" + w.x + "%;top:" + w.y + "%;width:" + w.size + "%;opacity:" + w.opacity;
  }

  function renderLower() {
    var l = scene.lowerThird;
    if (l) { lowerEl.querySelector(".n").textContent = l.name; lowerEl.querySelector(".s").textContent = l.subtitle; }
    lowerEl.classList.toggle("show", !!l);
  }

  var commentId = "", commentTimer = null;
  function renderComment() {
    var c = scene.commentOnScreen;
    if (!c) { commentId = ""; if (commentTimer) clearTimeout(commentTimer); commentEl.classList.remove("show"); return; }
    if (c.id === commentId) return;
    commentId = c.id;
    if (commentTimer) clearTimeout(commentTimer);
    commentEl.className = c.style === "bubble" || c.style === "minimal" ? c.style : "";
    commentEl.querySelector(".a").textContent = c.author + (c.platform ? " · " + c.platform : "");
    commentEl.querySelector(".t").textContent = c.text;
    var img = commentEl.querySelector("img");
    if (c.avatarUrl) { img.src = c.avatarUrl; img.style.display = "block"; } else img.style.display = "none";
    requestAnimationFrame(function () { commentEl.classList.add("show"); });
    if (c.hideAfterSec) commentTimer = setTimeout(function () { commentEl.classList.remove("show"); }, c.hideAfterSec * 1000);
  }

  function tickCountdown() {
    var c = scene.countdown;
    if (!c) { countdownEl.style.display = "none"; return; }
    var left = Math.max(0, c.endsAt - Date.now());
    if (left === 0 && Date.now() - c.endsAt > 5000) { countdownEl.style.display = "none"; return; }
    var s = Math.ceil(left / 1000), mm = Math.floor(s / 60), ss = s % 60;
    countdownEl.style.display = "block";
    countdownEl.querySelector(".l").textContent = c.label;
    countdownEl.querySelector(".c").textContent = (mm < 10 ? "0" : "") + mm + ":" + (ss < 10 ? "0" : "") + ss;
  }
  setInterval(tickCountdown, 250);

  var mediaSrc = "", mediaUpdated = -1, mediaEnded = false;
  function seekMedia() {
    var m = scene.media, pos = L.mediaPosition(m, Date.now());
    if (mediaEl.readyState >= 1 && Math.abs(mediaEl.currentTime - pos) > 0.8 && (!mediaEl.duration || pos < mediaEl.duration)) mediaEl.currentTime = pos;
  }
  function renderMedia() {
    var m = scene.media;
    if (!m || m.state === "none" || !m.url) {
      if (mediaSrc) { mediaEl.pause(); mediaEl.removeAttribute("src"); mediaEl.load(); mediaSrc = ""; mediaUpdated = -1; }
      mediaEl.style.opacity = "0";
      return;
    }
    mediaEl.muted = preview;
    mediaEl.loop = !!m.loop;
    if (mediaSrc !== m.url) { mediaSrc = m.url; mediaEnded = false; mediaUpdated = -1; mediaEl.src = m.url; }
    if (m.updatedAt !== mediaUpdated) { mediaUpdated = m.updatedAt; mediaEnded = false; seekMedia(); }
    mediaEl.style.opacity = mediaEnded ? "0" : "1";
    if (m.paused) mediaEl.pause();
    else if (!mediaEnded) { var pr = mediaEl.play(); if (pr && pr.catch) pr.catch(function () { /* autoplay blocked */ }); }
  }
  mediaEl.addEventListener("loadedmetadata", seekMedia);
  mediaEl.addEventListener("ended", function () { if (!mediaEl.loop) { mediaEnded = true; mediaEl.style.opacity = "0"; } });
  setInterval(function () { if (mediaSrc && !scene.media.paused && !mediaEnded) seekMedia(); }, 2000);

  // ---------- render loop ----------
  function render() {
    renderQueued = false;
    renderBackground(); renderTiles(); renderAudio(); renderMarquee(); renderWatermark(); renderLower(); renderComment(); renderMedia(); tickCountdown();
    if (!readySignalled && room) {
      readySignalled = true;
      setStatus("Connected");
      setTimeout(function () { setStatus(""); }, 1500);
      console.log("START_RECORDING"); // tells LiveKit Egress the page is ready to be recorded
    }
  }
  function requestRender() { if (!renderQueued) { renderQueued = true; requestAnimationFrame(render); } }
  window.__studio = { get scene() { return scene; }, render: render, fit: fitStage };
  requestRender();

  // ---------- connection ----------
  function start() {
    if (!LK) { setStatus("LiveKit client failed to load", true); return; }
    if (!wsUrl || !token) { setStatus("Waiting for connection details (url and token)", true); return; }
    room = new LK.Room({ adaptiveStream: false, dynacast: false });
    var E = LK.RoomEvent;
    [E.ParticipantConnected, E.ParticipantDisconnected, E.TrackSubscribed, E.TrackUnsubscribed, E.TrackMuted, E.TrackUnmuted, E.TrackPublished, E.TrackUnpublished,
      E.ParticipantMetadataChanged, E.ParticipantNameChanged].forEach(function (ev) { room.on(ev, requestRender); });
    room.on(E.RoomMetadataChanged, function (md) { applyMetadata(md); });
    room.on(E.ConnectionStateChanged, function (st) { setStatus("Connection: " + st); });
    room.on(E.Disconnected, function () { setStatus("Disconnected", true); console.log("END_RECORDING"); });
    connect();
  }
  function connect() {
    room.connect(wsUrl, token, { autoSubscribe: true }).then(function () {
      applyMetadata(room.metadata);
      requestRender();
    }).catch(function (e) {
      setStatus("Could not connect: " + (e && e.message ? e.message : e), true);
      setTimeout(connect, 3000);
    });
  }
  start();
})();
