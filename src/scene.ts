// SceneState: the single source of truth for what viewers see (see build prompt section 3).

export const LAYOUTS = ["grid", "speaker", "side_by_side", "pip", "screen_focus", "single", "cinema"] as const;
export type Layout = (typeof LAYOUTS)[number];

export interface SceneState {
  layout: Layout;
  /** How camera video fills its tile: auto (portrait feeds fit with bars, landscape fills), fill (crop), fit (whole picture, bars). */
  videoFit?: "auto" | "fill" | "fit";
  focusParticipantId?: string;
  background: { type: "color" | "gradient" | "image"; value: string };
  showPfpWhenCameraOff: boolean;
  showNameTags: boolean;
  participantOrder: string[];
  hiddenFromScreen: string[];
  marquee: {
    enabled: boolean; text: string; speed: number; font: string; size: number;
    color: string; bgColor: string; bgOpacity: number; position: "bottom" | "top"; bold: boolean;
  };
  watermark: { enabled: boolean; imageUrl: string; x: number; y: number; size: number; opacity: number };
  commentOnScreen?: { id: string; platform: string; author: string; avatarUrl?: string; text: string; style: string; hideAfterSec?: number };
  lowerThird?: { name: string; subtitle: string };
  countdown?: { endsAt: number; label: string };
  media: {
    state: "none" | "intro" | "outro" | "prerecorded"; assetId?: string; url?: string;
    // Playback sync (extension of the spec so play/pause/seek/loop work): position at updatedAt, in ms.
    paused?: boolean; loop?: boolean; positionMs?: number; updatedAt?: number;
  };
  theme: { primary: string; font: string };
}

export const DEFAULT_SCENE: SceneState = {
  layout: "grid",
  background: { type: "gradient", value: "linear-gradient(135deg, #1b1b2f, #162447)" },
  showPfpWhenCameraOff: true,
  showNameTags: true,
  participantOrder: [],
  hiddenFromScreen: [],
  marquee: {
    enabled: false, text: "", speed: 80, font: "Inter, system-ui, sans-serif", size: 36,
    color: "#ffffff", bgColor: "#000000", bgOpacity: 0.6, position: "bottom", bold: true,
  },
  watermark: { enabled: false, imageUrl: "", x: 88, y: 6, size: 12, opacity: 0.8 },
  media: { state: "none" },
  theme: { primary: "#6d4aff", font: "Inter, system-ui, sans-serif" },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const TOP_FIELDS = [
  "layout", "videoFit", "focusParticipantId", "background", "showPfpWhenCameraOff", "showNameTags", "participantOrder",
  "hiddenFromScreen", "marquee", "watermark", "commentOnScreen", "lowerThird", "countdown", "media", "theme",
] as const;
const OPTIONAL_TOP = new Set(["videoFit", "focusParticipantId", "commentOnScreen", "lowerThird", "countdown"]);
const GROUP_FIELDS: Record<string, readonly string[]> = {
  background: ["type", "value"],
  marquee: ["enabled", "text", "speed", "font", "size", "color", "bgColor", "bgOpacity", "position", "bold"],
  watermark: ["enabled", "imageUrl", "x", "y", "size", "opacity"],
  media: ["state", "assetId", "url", "paused", "loop", "positionMs", "updatedAt"],
  theme: ["primary", "font"],
};

const COLOR_RE = /^[#\w(),.%\s-]{1,64}$/;
const FONT_RE = /^[\w\s,'"-]{1,100}$/;
const GRADIENT_RE = /^[\w#(),.%\s-]{1,512}$/;
const HTTPS_RE = /^https:\/\/\S{1,2040}$/;
const ID_RE = /^[^\u0000-\u001f]{1,128}$/;
const STYLE_RE = /^[\w-]{1,64}$/;

class Checker {
  errors: string[] = [];
  err(msg: string) { this.errors.push(msg); }

  keys(o: Obj, allowed: readonly string[], path: string) {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) this.err(`${path}${k} is not a known field`);
  }
  str(v: unknown, path: string, o: { max: number; min?: number; re?: RegExp; reMsg?: string }): string | undefined {
    if (typeof v !== "string") { this.err(`${path} must be a string`); return undefined; }
    if (v.length < (o.min ?? 0) || v.length > o.max) { this.err(`${path} must be ${o.min ?? 0} to ${o.max} characters`); return undefined; }
    if (o.re && !o.re.test(v)) { this.err(`${path} ${o.reMsg ?? "has invalid characters"}`); return undefined; }
    return v;
  }
  num(v: unknown, path: string, min: number, max: number, integer = false): number | undefined {
    if (typeof v !== "number" || !Number.isFinite(v)) { this.err(`${path} must be a number`); return undefined; }
    if (v < min || v > max) { this.err(`${path} must be between ${min} and ${max}`); return undefined; }
    if (integer && !Number.isInteger(v)) { this.err(`${path} must be a whole number`); return undefined; }
    return v;
  }
  bool(v: unknown, path: string): boolean | undefined {
    if (typeof v !== "boolean") { this.err(`${path} must be true or false`); return undefined; }
    return v;
  }
  oneOf<T extends string>(v: unknown, path: string, allowed: readonly T[]): T | undefined {
    if (typeof v !== "string" || !allowed.includes(v as T)) { this.err(`${path} must be one of: ${allowed.join(", ")}`); return undefined; }
    return v as T;
  }
  ids(v: unknown, path: string): string[] | undefined {
    if (!Array.isArray(v) || v.length > 50) { this.err(`${path} must be a list of up to 50 ids`); return undefined; }
    const out: string[] = [];
    v.forEach((x, i) => { const s = this.str(x, `${path}[${i}]`, { max: 128, min: 1, re: ID_RE }); if (s !== undefined) out.push(s); });
    return out;
  }
  obj(v: unknown, path: string, allowed: readonly string[]): Obj | undefined {
    if (!isObj(v)) { this.err(`${path} must be an object`); return undefined; }
    this.keys(v, allowed, `${path}.`);
    return v;
  }
  url(v: unknown, path: string, allowEmpty: boolean): string | undefined {
    if (allowEmpty && v === "") return "";
    return this.str(v, path, { max: 2048, re: HTTPS_RE, reMsg: "must be an https:// URL" });
  }
}

export type SceneResult = { ok: true; scene: SceneState } | { ok: false; errors: string[] };

export function validateScene(input: unknown): SceneResult {
  const c = new Checker();
  if (!isObj(input)) return { ok: false, errors: ["scene must be an object"] };
  c.keys(input, TOP_FIELDS, "");
  const s = input;

  const layout = c.oneOf(s.layout, "layout", LAYOUTS);
  const showPfp = c.bool(s.showPfpWhenCameraOff, "showPfpWhenCameraOff");
  const showNames = c.bool(s.showNameTags, "showNameTags");
  const order = c.ids(s.participantOrder, "participantOrder");
  const hidden = c.ids(s.hiddenFromScreen, "hiddenFromScreen");

  let videoFit: SceneState["videoFit"];
  if (s.videoFit !== undefined) videoFit = c.oneOf(s.videoFit, "videoFit", ["auto", "fill", "fit"] as const);

  let focus: string | undefined;
  if (s.focusParticipantId !== undefined) focus = c.str(s.focusParticipantId, "focusParticipantId", { max: 128, min: 1, re: ID_RE });

  let background: SceneState["background"] | undefined;
  const bg = c.obj(s.background, "background", GROUP_FIELDS.background!);
  if (bg) {
    const type = c.oneOf(bg.type, "background.type", ["color", "gradient", "image"] as const);
    let value: string | undefined;
    if (type === "color") value = c.str(bg.value, "background.value", { max: 64, min: 1, re: COLOR_RE });
    else if (type === "gradient") value = c.str(bg.value, "background.value", { max: 512, min: 1, re: GRADIENT_RE });
    else if (type === "image") value = c.url(bg.value, "background.value", false);
    if (type && value !== undefined) background = { type, value };
  }

  let marquee: SceneState["marquee"] | undefined;
  const m = c.obj(s.marquee, "marquee", GROUP_FIELDS.marquee!);
  if (m) {
    const r = {
      enabled: c.bool(m.enabled, "marquee.enabled"),
      text: c.str(m.text, "marquee.text", { max: 500 }),
      speed: c.num(m.speed, "marquee.speed", 1, 1000),
      font: c.str(m.font, "marquee.font", { max: 100, min: 1, re: FONT_RE }),
      size: c.num(m.size, "marquee.size", 8, 200),
      color: c.str(m.color, "marquee.color", { max: 64, min: 1, re: COLOR_RE }),
      bgColor: c.str(m.bgColor, "marquee.bgColor", { max: 64, min: 1, re: COLOR_RE }),
      bgOpacity: c.num(m.bgOpacity, "marquee.bgOpacity", 0, 1),
      position: c.oneOf(m.position, "marquee.position", ["bottom", "top"] as const),
      bold: c.bool(m.bold, "marquee.bold"),
    };
    if (Object.values(r).every((x) => x !== undefined)) marquee = r as SceneState["marquee"];
  }

  let watermark: SceneState["watermark"] | undefined;
  const w = c.obj(s.watermark, "watermark", GROUP_FIELDS.watermark!);
  if (w) {
    const r = {
      enabled: c.bool(w.enabled, "watermark.enabled"),
      imageUrl: c.url(w.imageUrl, "watermark.imageUrl", true),
      x: c.num(w.x, "watermark.x", 0, 100),
      y: c.num(w.y, "watermark.y", 0, 100),
      size: c.num(w.size, "watermark.size", 1, 100),
      opacity: c.num(w.opacity, "watermark.opacity", 0, 1),
    };
    if (Object.values(r).every((x) => x !== undefined)) watermark = r as SceneState["watermark"];
  }

  let commentOnScreen: SceneState["commentOnScreen"];
  if (s.commentOnScreen !== undefined) {
    const o = c.obj(s.commentOnScreen, "commentOnScreen", ["id", "platform", "author", "avatarUrl", "text", "style", "hideAfterSec"]);
    if (o) {
      const id = c.str(o.id, "commentOnScreen.id", { max: 128, min: 1 });
      const platform = c.str(o.platform, "commentOnScreen.platform", { max: 32, min: 1 });
      const author = c.str(o.author, "commentOnScreen.author", { max: 100 });
      const text = c.str(o.text, "commentOnScreen.text", { max: 1000 });
      const style = c.str(o.style, "commentOnScreen.style", { max: 64, min: 1, re: STYLE_RE });
      const avatarUrl = o.avatarUrl === undefined ? undefined : c.url(o.avatarUrl, "commentOnScreen.avatarUrl", false);
      const hideAfterSec = o.hideAfterSec === undefined ? undefined : c.num(o.hideAfterSec, "commentOnScreen.hideAfterSec", 1, 600);
      if (id !== undefined && platform !== undefined && author !== undefined && text !== undefined && style !== undefined
          && (o.avatarUrl === undefined || avatarUrl !== undefined) && (o.hideAfterSec === undefined || hideAfterSec !== undefined)) {
        commentOnScreen = { id, platform, author, text, style, ...(avatarUrl !== undefined ? { avatarUrl } : {}), ...(hideAfterSec !== undefined ? { hideAfterSec } : {}) };
      }
    }
  }

  let lowerThird: SceneState["lowerThird"];
  if (s.lowerThird !== undefined) {
    const o = c.obj(s.lowerThird, "lowerThird", ["name", "subtitle"]);
    if (o) {
      const name = c.str(o.name, "lowerThird.name", { max: 100 });
      const subtitle = c.str(o.subtitle, "lowerThird.subtitle", { max: 200 });
      if (name !== undefined && subtitle !== undefined) lowerThird = { name, subtitle };
    }
  }

  let countdown: SceneState["countdown"];
  if (s.countdown !== undefined) {
    const o = c.obj(s.countdown, "countdown", ["endsAt", "label"]);
    if (o) {
      const endsAt = c.num(o.endsAt, "countdown.endsAt", 0, 8.64e15, true);
      const label = c.str(o.label, "countdown.label", { max: 100 });
      if (endsAt !== undefined && label !== undefined) countdown = { endsAt, label };
    }
  }

  let media: SceneState["media"] | undefined;
  const md = c.obj(s.media, "media", GROUP_FIELDS.media!);
  if (md) {
    const state = c.oneOf(md.state, "media.state", ["none", "intro", "outro", "prerecorded"] as const);
    const assetId = md.assetId === undefined ? undefined : c.str(md.assetId, "media.assetId", { max: 64, min: 1, re: STYLE_RE });
    const url = md.url === undefined ? undefined : c.url(md.url, "media.url", false);
    const paused = md.paused === undefined ? undefined : c.bool(md.paused, "media.paused");
    const loop = md.loop === undefined ? undefined : c.bool(md.loop, "media.loop");
    const positionMs = md.positionMs === undefined ? undefined : c.num(md.positionMs, "media.positionMs", 0, 8.64e7);
    const updatedAt = md.updatedAt === undefined ? undefined : c.num(md.updatedAt, "media.updatedAt", 0, 8.64e15, true);
    const present = (raw: unknown, v: unknown) => raw === undefined || v !== undefined;
    if (state && present(md.assetId, assetId) && present(md.url, url) && present(md.paused, paused) && present(md.loop, loop) && present(md.positionMs, positionMs) && present(md.updatedAt, updatedAt)) {
      media = { state, ...(assetId !== undefined ? { assetId } : {}), ...(url !== undefined ? { url } : {}), ...(paused !== undefined ? { paused } : {}),
        ...(loop !== undefined ? { loop } : {}), ...(positionMs !== undefined ? { positionMs } : {}), ...(updatedAt !== undefined ? { updatedAt } : {}) };
    }
  }

  let theme: SceneState["theme"] | undefined;
  const t = c.obj(s.theme, "theme", GROUP_FIELDS.theme!);
  if (t) {
    const primary = c.str(t.primary, "theme.primary", { max: 64, min: 1, re: COLOR_RE });
    const font = c.str(t.font, "theme.font", { max: 100, min: 1, re: FONT_RE });
    if (primary !== undefined && font !== undefined) theme = { primary, font };
  }

  if (c.errors.length) return { ok: false, errors: c.errors };
  const scene: SceneState = {
    layout: layout!, background: background!, showPfpWhenCameraOff: showPfp!, showNameTags: showNames!,
    participantOrder: order!, hiddenFromScreen: hidden!, marquee: marquee!, watermark: watermark!,
    media: media!, theme: theme!,
    ...(videoFit !== undefined ? { videoFit } : {}),
    ...(focus !== undefined ? { focusParticipantId: focus } : {}),
    ...(commentOnScreen ? { commentOnScreen } : {}),
    ...(lowerThird ? { lowerThird } : {}),
    ...(countdown ? { countdown } : {}),
  };
  return { ok: true, scene };
}

/**
 * Merge-patch semantics:
 *  - plain fields and lists are replaced
 *  - background / marquee / watermark / media / theme are merged field by field
 *  - focusParticipantId / commentOnScreen / lowerThird / countdown are replaced as a whole, or removed with null
 *  - media.assetId / media.url can be removed with null
 */
export function applyScenePatch(current: SceneState, patch: unknown): SceneResult {
  if (!isObj(patch)) return { ok: false, errors: ["scene patch must be an object"] };
  const errors: string[] = [];
  const next: Obj = structuredClone(current) as unknown as Obj;
  for (const [k, v] of Object.entries(patch)) {
    if (!(TOP_FIELDS as readonly string[]).includes(k)) { errors.push(`${k} is not a known field`); continue; }
    if (OPTIONAL_TOP.has(k)) {
      if (v === null) delete next[k]; else next[k] = v;
    } else if (GROUP_FIELDS[k]) {
      if (!isObj(v)) { errors.push(`${k} must be an object`); continue; }
      const merged: Obj = { ...(next[k] as Obj) };
      for (const [sk, sv] of Object.entries(v)) {
        if (!GROUP_FIELDS[k]!.includes(sk)) { errors.push(`${k}.${sk} is not a known field`); continue; }
        if (sv === null && k === "media" && sk !== "state") delete merged[sk]; else merged[sk] = sv;
      }
      next[k] = merged;
    } else {
      next[k] = v;
    }
  }
  const checked = validateScene(next);
  if (errors.length || !checked.ok) return { ok: false, errors: [...errors, ...(checked.ok ? [] : checked.errors)] };
  return checked;
}
