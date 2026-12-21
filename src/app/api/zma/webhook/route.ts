/**
 * POST /api/zma/webhook — Webhook trung tâm nhận sự kiện Zalo Mini App
 * (`user.revoke.consent`, `user.delete.data`) rồi fan-out xoá liên kết Zalo
 * tới TẤT CẢ các backend nhà máy (Spartronics, ZAVN, HAFU...).
 *
 * Bảo mật:
 * - Bắt buộc kiểm chữ ký `X-ZEvent-Signature` (SHA-256(rawBody + secret)) và `appId`.
 * - Probe rỗng `{}` hoặc GET/HEAD trả 200 để Zalo kiểm tra kết nối mà không động DB.
 */
import { createHash, timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"

import {
  gatewayInternalSecret,
  getEnabledTenants,
} from "@/lib/zma-gateway/tenants"

export const dynamic = "force-dynamic"

interface ZaloWebhookPayload {
  event?: string
  appId?: string
  userId?: string
  timestamp?: number
}

function configuredSecrets(): string[] {
  return [
    process.env.ZALO_MINIAPP_API_KEY?.trim(),
    process.env.ZALO_APP_SECRET?.trim(),
  ].filter((v): v is string => Boolean(v))
}

function computeZaloMac(
  payload: Record<string, unknown>,
  secret: string
): string {
  const keys = Object.keys(payload).sort()
  let content = ""
  for (const key of keys) {
    const val = payload[key]
    if (val === undefined) continue
    content +=
      typeof val === "object" && val !== null ? JSON.stringify(val) : String(val)
  }
  return createHash("sha256").update(`${content}${secret}`).digest("hex")
}

function verifySignature(
  payload: Record<string, unknown>,
  signatureHeader: string | null
): boolean {
  const secrets = configuredSecrets()
  if (secrets.length === 0 || !signatureHeader) return false
  const provided = signatureHeader.trim().toLowerCase()
  if (!provided) return false
  const providedBuf = Buffer.from(provided, "utf8")
  for (const secret of secrets) {
    const expected = computeZaloMac(payload, secret).toLowerCase()
    const expectedBuf = Buffer.from(expected, "utf8")
    if (
      providedBuf.length === expectedBuf.length &&
      timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return true
    }
  }
  return false
}

export async function GET() {
  return NextResponse.json({ status: "ok" })
}

export async function HEAD() {
  return new NextResponse(null, { status: 200 })
}

export async function POST(req: Request) {
  const rawBody = await req.text()
  if (!rawBody.trim() || rawBody.trim() === "{}") {
    return NextResponse.json({ message: "ok" })
  }

  let payload: ZaloWebhookPayload
  try {
    payload = JSON.parse(rawBody) as ZaloWebhookPayload
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  if (!payload.event && !payload.userId) {
    return NextResponse.json({ message: "ok" })
  }

  const sig = req.headers.get("x-zevent-signature")
  if (!verifySignature(payload as Record<string, unknown>, sig)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  const configuredAppId = process.env.ZALO_APP_ID?.trim()
  if (configuredAppId && payload.appId && payload.appId !== configuredAppId) {
    return NextResponse.json({ error: "Invalid appId" }, { status: 401 })
  }

  const event = payload.event?.trim()
  const userId = payload.userId?.trim()

  if (
    userId &&
    (event === "user.revoke.consent" || event === "user.delete.data")
  ) {
    const internalSecret = gatewayInternalSecret()
    if (!internalSecret) {
      console.error(
        "[zma-gateway/webhook] Thiếu ZMA_GATEWAY_SECRET — không thể fan-out thu hồi quyền"
      )
      return NextResponse.json(
        { error: "Gateway misconfigured" },
        { status: 500 }
      )
    }
    const tenants = getEnabledTenants()
    const results = await Promise.all(
      tenants.map(async (t) => {
        try {
          const res = await fetch(`${t.apiBase}/api/zma/internal/revoke-zalo`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-zma-gateway-secret": internalSecret,
            },
            body: JSON.stringify({ zalo_user_id: userId }),
            cache: "no-store",
            signal: AbortSignal.timeout(6_000),
          })
          // 404 = backend đơn vị chưa bật /api/zma/internal/* (không có dữ liệu Zalo để gỡ)
          if (res.ok || res.status === 404) return { tenant: t.id, ok: true }
          console.error(
            `[zma-gateway/webhook] revoke ${t.id} HTTP ${res.status}`
          )
          return { tenant: t.id, ok: false }
        } catch (err) {
          console.error(`[zma-gateway/webhook] revoke ${t.id} failed:`, err)
          return { tenant: t.id, ok: false }
        }
      })
    )
    const failed = results.filter((r) => !r.ok)
    if (failed.length > 0) {
      // Trả 502 để nền tảng Zalo tự động retry sự kiện thu hồi quyền.
      return NextResponse.json(
        {
          error: "Partial revocation failure",
          failedTenants: failed.map((f) => f.tenant),
        },
        { status: 502 }
      )
    }
  }

  return NextResponse.json({ message: "ok" })
}
