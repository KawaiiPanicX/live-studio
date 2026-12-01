// Pure layout maths for the Overlay Page (no DOM). Design canvas is 1920x1080.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.StudioLayout = factory();
})(typeof self !== "undefined" ? self : this, function () {
  var GAP = 16;

  /** Best grid (cols x rows) for n 16:9 tiles inside W x H, rows centred. */
  function gridRects(n, W, H) {
    if (n <= 0) return [];
    var best = null;
    for (var cols = 1; cols <= n; cols++) {
      var rows = Math.ceil(n / cols);
      var cw = (W - GAP * (cols + 1)) / cols, ch = (H - GAP * (rows + 1)) / rows;
      var tw = cw, th = (tw * 9) / 16;
      if (th > ch) { th = ch; tw = (th * 16) / 9; }
      if (!best || tw * th > best.area) best = { cols: cols, rows: rows, tw: tw, th: th, area: tw * th };
    }
    var rects = [], totalH = best.rows * best.th + (best.rows - 1) * GAP, y = (H - totalH) / 2;
    for (var r = 0; r < best.rows; r++) {
      var inRow = r < best.rows - 1 ? best.cols : n - best.cols * (best.rows - 1);
      var rowW = inRow * best.tw + (inRow - 1) * GAP, x = (W - rowW) / 2;
      for (var c = 0; c < inRow; c++) { rects.push({ x: x, y: y, w: best.tw, h: best.th }); x += best.tw + GAP; }
      y += best.th + GAP;
    }
    return rects;
  }

  /** Cameras that may appear on the program: not pending, not hidden (backstage), in the admin's order. */
  function selectCameras(scene, tiles) {
    var hidden = {};
    (scene.hiddenFromScreen || []).forEach(function (id) { hidden[id] = true; });
    var order = scene.participantOrder || [];
    var cams = tiles.filter(function (t) { return t.kind === "camera" && t.role !== "pending" && !hidden[t.identity]; });
    return cams
      .map(function (t, i) { var o = order.indexOf(t.identity); return { t: t, k: o < 0 ? 1e6 + i : o }; })
      .sort(function (a, b) { return a.k - b.k; })
      .map(function (x) { return x.t; });
  }

  function strip(items, x, y, w, H, z) {
    var out = {}, m = items.length;
    if (!m) return out;
    var h = Math.min((w * 9) / 16, tw = (h * 16) / 9, (H - GAP * (m - 1)) / m), total = m * h + (m - 1) * GAP, yy = y + (H - total) / 2;
    items.forEach(function (t) { out[t.id] = { x: x + (w - tw) / 2, y: yy, w: tw, h: h, fit: "cover", z: z }; yy += h + GAP; });
    return out;
  }

  function mainWithStrip(main, others, W, H) {
    var out = {};
    var mainW = others.length ? W * 0.76 - GAP * 1.5 : W - GAP * 2;
    var mainH = (mainW * 9) / 16;
    out[main.id] = { x: GAP, y: (H - mainH) / 2, w: mainW, h: mainH, fit: main.kind === "screen" ? "contain" : "cover", z: 1 };if (others.length) {
      var sx = W * 0.76 + GAP * 0.5;
      Object.assign(out, strip(others, sx, GAP, W - sx - GAP, H - GAP * 2, 1));
    }
    return out;
  }

  /**
   * scene: SceneState; tiles: [{id, identity, kind: "camera"|"screen", role}]
   * Returns { rects: {tileId: {x,y,w,h,fit,z}} }; tiles missing from rects are not shown.
   */
  function computeLayout(scene, tiles, W, H) {
    W = W || 1920; H = H || 1080;
    var cams = selectCameras(scene, tiles);
    var screens = tiles.filter(function (t) { return t.kind === "screen" && t.role !== "pending" && (scene.hiddenFromScreen || []).indexOf(t.identity) < 0; });
    var rects = {};
    var focus = cams.filter(function (t) { return t.identity === scene.focusParticipantId; })[0] || cams[0];
    var others = cams.filter(function (t) { return t !== focus; });
    var layout = scene.layout;
    if (layout === "screen_focus" && !screens.length) layout = "speaker";

    if (layout === "grid") {
      var g = gridRects(cams.length, W, H);
      cams.forEach(function (t, i) { rects[t.id] = Object.assign({ fit: "cover", z: 1 }, g[i]); });
    } else if (layout === "speaker" && focus) {
      rects = mainWithStrip(focus, others, W, H);
    } else if (layout === "side_by_side" && focus) {
      var two = [focus].concat(others).slice(0, 2), w2 = (W - GAP * 3) / 2, h2 = (w2 * 9) / 16;
      two.forEach(function (t, i) { rects[t.id] = { x: GAP + i * (w2 + GAP), y: (H - h2) / 2, w: w2, h: h2, fit: "cover", z: 1 }; });
    } else if (layout === "pip" && focus) {
      rects[focus.id] = { x: 0, y: 0, w: W, h: H, fit: "cover", z: 1 };
      if (others[0]) { var pw = W * 0.24; rects[others[0].id] = { x: W - pw - 48, y: H - (pw * 9) / 16 - 48, w: pw, h: (pw * 9) / 16, fit: "cover", z: 2 }; }
    } else if (layout === "screen_focus") {
      rects = mainWithStrip(screens[0], cams, W, H);
    } else if (layout === "single" && focus) {
      rects[focus.id] = { x: 0, y: 0, w: W, h: H, fit: "cover", z: 1 };
    } else if (layout === "cinema" && focus) {
      var ch = (W * 9) / 21;
      rects[focus.id] = { x: 0, y: (H - ch) / 2, w: W, h: ch, fit: "cover", z: 1 };
    }
    return { rects: rects };
  }

  /** Where a synced video should be right now, in seconds. */
  function mediaPosition(media, now) {
    if (!media || media.state === "none") return 0;
    var base = (media.positionMs || 0) / 1000;
    if (media.paused || !media.updatedAt) return base;
    return base + Math.max(0, now - media.updatedAt) / 1000;
  }

  /** Marquee scroll duration in ms for a text of textW px crossing a frame of frameW px at speed px/s. */
  function marqueeDuration(textW, frameW, speed) {
    return Math.max(1000, ((textW + frameW) / Math.max(1, speed)) * 1000);
  }

  return { gridRects: gridRects, selectCameras: selectCameras, computeLayout: computeLayout, mediaPosition: mediaPosition, marqueeDuration: marqueeDuration, GAP: GAP };
});
