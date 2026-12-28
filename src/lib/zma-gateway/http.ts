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

// ---- Chống brute-force 4 số cuối SĐT & dò mã NV theo zalo_user_id ----------
interface FailureState {
  fails: number
  lockedUntil: number
  updatedAt: number
}

interface ProbeState {
  codes: Set<string>
  resetAt: number
}

const failureStates = new Map<string, FailureState>()
const probeStates = new Map<string, ProbeState>()

const MAX_PHONE_FAILS = 5
const LOCKOUT_MS = 15 * 60_000
const MAX_DISTINCT_CODES_PER_DAY = 5
const DAY_MS = 24 * 60 * 60_000

export function checkZaloLinkLockout(zaloUserId: string): {
  locked: boolean
  retryAfterSeconds: number
} {
  const now = Date.now()
  const st = failureStates.get(zaloUserId)
  if (!st) return { locked: false, retryAfterSeconds: 0 }
  if (st.lockedUntil > now) {
    return {
      locked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((st.lockedUntil - now) / 1000)),
    }
  }
  if (now - st.updatedAt > LOCKOUT_MS) {
    failureStates.delete(zaloUserId)
  }
  return { locked: false, retryAfterSeconds: 0 }
}

export function recordZaloPhoneFailure(zaloUserId: string): {
  locked: boolean
  retryAfterSeconds: number
} {
  const now = Date.now()
  if (failureStates.size > 5_000) {
    for (const [k, v] of failureStates.entries()) {
      if (now > v.lockedUntil && now - v.updatedAt > LOCKOUT_MS) {
        failureStates.delete(k)
      }
    }
  }
  const cur = failureStates.get(zaloUserId)
  const fails = (cur && now - cur.updatedAt <= LOCKOUT_MS ? cur.fails : 0) + 1
  const lockedUntil = fails >= MAX_PHONE_FAILS ? now + LOCKOUT_MS : 0
  failureStates.set(zaloUserId, { fails, lockedUntil, updatedAt: now })
  return {
    locked: lockedUntil > now,
    retryAfterSeconds: lockedUntil > now ? Math.ceil(LOCKOUT_MS / 1000) : 0,
  }
}

export function clearZaloLinkGuard(zaloUserId: string): void {
  failureStates.delete(zaloUserId)
}

/**
 * Giới hạn tối đa 5 mã NV khác nhau / 24h cho mỗi tài khoản Zalo.
 * Thử lại cùng 1 mã (VD nhập thêm 4 số cuối hoặc chọn đơn vị khi trùng mã) KHÔNG tính thêm lượt.
 */
export function checkDistinctCodeQuota(
  zaloUserId: string,
  rawCode: string
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now()
  if (probeStates.size > 5_000) {
    for (const [k, v] of probeStates.entries()) {
      if (now >= v.resetAt) probeStates.delete(k)
    }
  }
  const codeKey = rawCode.trim().toUpperCase()
  let st = probeStates.get(zaloUserId)
  if (!st || now >= st.resetAt) {
    st = { codes: new Set<string>(), resetAt: now + DAY_MS }
    probeStates.set(zaloUserId, st)
  }
  if (st.codes.has(codeKey)) {
    return { allowed: true, retryAfterSeconds: 0 }
  }
  if (st.codes.size >= MAX_DISTINCT_CODES_PER_DAY) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((st.resetAt - now) / 1000)),
    }
  }
  st.codes.add(codeKey)
  return { allowed: true, retryAfterSeconds: 0 }
}
