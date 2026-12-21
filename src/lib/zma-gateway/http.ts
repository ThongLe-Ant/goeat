/**
 * Tiện ích CORS & Rate-limit cho GoEat ZMA Gateway.
 * WebView Zalo chạy ở origin h5.zdn.vn — mọi route /api/zma/* phải gắn CORS rõ ràng.
 */
import { NextResponse } from "next/server"

export const ZMA_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept-Language",
  "Access-Control-Max-Age": "86400",
}

export function zmaJson(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: {
      ...ZMA_CORS_HEADERS,
      "Cache-Control": "no-store",
      ...(init.headers ?? {}),
    },
  })
}

export function zmaOptionsResponse(): NextResponse {
  return new NextResponse(null, { status: 204, headers: ZMA_CORS_HEADERS })
}

export function clientIpOf(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")
  if (fwd) return fwd.split(",")[0].trim()
  return req.headers.get("x-real-ip")?.trim() || "unknown"
}

interface Bucket {
  count: number
  resetAt: number
}

const buckets = new Map<string, Bucket>()
let lastSweep = Date.now()

export function checkGatewayRateLimit(
  key: string,
  opts: { windowMs: number; max: number }
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now()
  if (now - lastSweep > 60_000 || buckets.size > 5_000) {
    lastSweep = now
    for (const [k, b] of buckets.entries()) {
      if (now >= b.resetAt) buckets.delete(k)
    }
  }

  const cur = buckets.get(key)
  if (!cur || now >= cur.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + opts.windowMs })
    return { allowed: true, retryAfterSeconds: 0 }
  }
  cur.count += 1
  if (cur.count <= opts.max) {
    return { allowed: true, retryAfterSeconds: 0 }
  }
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)),
  }
}
