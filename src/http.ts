import type { Env } from "./env.ts";

export class ApiError extends Error {
  status: number;
  details?: string[];
  headers?: Record<string, string>;
  constructor(status: number, message: string, details?: string[], headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.details = details;
    this.headers = headers;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function errorResponse(e: ApiError): Response {
  return json({ ok: false, error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status, e.headers);
}

/** Parse a JSON object body. With `optional`, an empty body gives {}. */
export async function readJson(req: Request, optional = false): Promise<Record<string, any>> {
  const text = await req.text();
  if (!text.trim()) {
    if (optional) return {};
    throw new ApiError(400, "Request body must be a JSON object");
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ApiError(400, "Request body is not valid JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ApiError(400, "Request body must be a JSON object");
  return v as Record<string, any>;
}

export interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: Record<string, string>;
}
export type Handler = (c: Ctx) => Promise<Response>;
export type AuthLevel = "admin" | "public";

interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
  auth: AuthLevel;
  allowQueryToken: boolean;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: { auth?: AuthLevel; allowQueryToken?: boolean } = {}): this {
    const keys: string[] = [];
    const src = pattern.replace(/:([A-Za-z]+)/g, (_m, k: string) => {
      keys.push(k);
      return "([^/]+)";
    });
    this.routes.push({
      method,
      re: new RegExp(`^${src}/?$`),
      keys,
      handler,
      auth: opts.auth ?? "admin",
      allowQueryToken: opts.allowQueryToken ?? false,
    });
    return this;
  }

  match(method: string, path: string) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] ?? "")));
      return { handler: r.handler, params, auth: r.auth, allowQueryToken: r.allowQueryToken, methodNotAllowed: false };
    }
    return pathMatched ? { methodNotAllowed: true as const } : null;
  }
}

export function newId(): string {
  // 16 chars, ~80 bits, lowercase base32
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (const b of bytes) out += alphabet[b % 32];
  return out;
}

/** 8-character invite code without look-alike characters. */
export function newCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = "";
  for (const b of bytes) out += alphabet[b % 32];
  return out;
}

/** Read a field that may arrive as snake_case or camelCase (LiveKit JSON can use either). */
export function pick(o: any, snake: string): any {
  if (o == null) return undefined;
  if (o[snake] !== undefined) return o[snake];
  const camel = snake.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  return o[camel];
}
