/**
 * POST /api/zma/auth/link-phone — Chính sách 6.5 Zalo Mini App ("Liên kết tài khoản").
 *
 * Chỉ được gọi SAU KHI người dùng đã đăng nhập thành công và chủ động chọn
 * "Liên kết tài khoản" trong trang Cá nhân để đồng bộ số điện thoại Zalo với hồ sơ HR.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkGatewayRateLimit,
  clientIpOf,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import { gatewayInternalSecret } from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  fetchZaloPhone,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

export async function POST(req: Request) {
  const rl = checkGatewayRateLimit(`gw:link-phone:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 20,
  })
  if (!rl.allowed) {
    return zmaJson(
      { error: "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút." },
      {
        status: 429,
        headers: { "Retry-After": String(rl.retryAfterSeconds) },
      }
    )
  }

  const secret = gatewayInternalSecret()
  if (!secret) {
    return zmaJson(
      {
        code: "GATEWAY_MISCONFIGURED",
        error: "Máy chủ Gateway chưa cấu hình ZMA_GATEWAY_SECRET.",
      },
      { status: 500 }
    )
  }

  const body = (await req.json().catch(() => null)) as {
    app_id?: string
    access_token?: string
    phone_token?: string
    tenant_id?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const phoneToken = body?.phone_token?.trim()
  const tenant = findAppTenant(app, body?.tenant_id ?? app.lockedTenantId)

  if (!accessToken || !phoneToken || !tenant) {
    return zmaJson(
      { error: "Thiếu thông tin xác thực để liên kết số điện thoại." },
      { status: 400 }
    )
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)
    const phone = await fetchZaloPhone(accessToken, phoneToken, app.appSecret)

    const res = await fetch(`${tenant.apiBase}/api/zma/internal/link-phone`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-zma-gateway-secret": secret,
      },
      body: JSON.stringify({
        zalo_user_id: identity.id,
        phone,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    })

    const json = (await res.json().catch(() => ({}))) as {
      employee?: Record<string, unknown>
      code?: string
      error?: string
      message?: string
    }

    if (!res.ok) {
      return zmaJson(
        {
          code: json.code,
          error:
            json.error ||
            json.message ||
            "Không thể liên kết số điện thoại lúc này.",
        },
        { status: res.status }
      )
    }

    return zmaJson({ employee: json.employee })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link-phone error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
