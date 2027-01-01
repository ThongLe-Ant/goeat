/**
 * POST /api/zma/auth/link-confirm — Bước 2 liên kết tài khoản Zalo 2 bước.
 *
 * Body: `{ access_token, confirm_ticket, tenant_id }` (chấp nhận thiếu `tenant_id` nếu
 * Gateway chỉ bật 1 đơn vị hoặc ticket có tiền tố `<tenant_id>.`).
 * - Xác thực `access_token` qua Zalo Graph.
 * - Gọi `POST {apiBase}/api/zma/internal/link-confirm` của đơn vị đích.
 * - Thành công: xoá bộ đếm lỗi SĐT và trả đúng định dạng `/api/zma/auth/link`
 *   (gồm `mode`, `tenant`, `apiBase`, `token`, `employee`, `linkedTenants`, `matches`).
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkGatewayRateLimit,
  checkZaloLinkLockout,
  clearZaloLinkGuard,
  clientIpOf,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import {
  collectLinkedTenants,
  forwardBackendError,
  rateLimitErrorResponse,
  readBackendJson,
} from "@/lib/zma-gateway/internal"
import {
  gatewayInternalSecret,
  toPublicTenant,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

export async function POST(req: Request) {
  const rl = checkGatewayRateLimit(`gw:link-confirm:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 20,
  })
  if (!rl.allowed) {
    return rateLimitErrorResponse(
      "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.",
      rl.retryAfterSeconds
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
    confirm_ticket?: string
    tenant_id?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const confirmTicket = body?.confirm_ticket?.trim()
  const rawTenantId = body?.tenant_id?.trim()

  if (!accessToken || !confirmTicket) {
    return zmaJson(
      {
        code: "TICKET_INVALID",
        error: "Thiếu thông tin xác nhận liên kết.",
      },
      { status: 400 }
    )
  }

  const allTenants = app.tenants
  let targetTenant: ZmaTenantConfig | null = null
  if (rawTenantId) {
    targetTenant = findAppTenant(app, rawTenantId)
    if (!targetTenant) {
      return zmaJson({ error: "Đơn vị nhà máy không hợp lệ." }, { status: 400 })
    }
  } else {
    // Mini App đôi khi bỏ trống tenant_id nếu không resolve được từ bộ nhớ cục bộ;
    // hỗ trợ nhận diện tiền tố `<tenant_id>.` hoặc hệ thống chỉ có 1 đơn vị,
    // nhưng không broadcast confirm_ticket sang các đơn vị khác để tránh lộ ticket.
    const dotIdx = confirmTicket.indexOf(".")
    if (dotIdx > 0) {
      targetTenant = findAppTenant(app, confirmTicket.slice(0, dotIdx))
    }
    if (!targetTenant && allTenants.length === 1) {
      targetTenant = allTenants[0]
    }
    if (!targetTenant) {
      return zmaJson(
        {
          code: "TENANT_REQUIRED",
          error: "Thiếu thông tin đơn vị nhà máy để xác nhận liên kết.",
        },
        { status: 400 }
      )
    }
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)

    const lock = checkZaloLinkLockout(identity.id)
    if (lock.locked) {
      return rateLimitErrorResponse(
        "Bạn nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút hoặc liên hệ HR để hỗ trợ.",
        lock.retryAfterSeconds
      )
    }

    const userRl = checkGatewayRateLimit(`gw:link-confirm-u:${identity.id}`, {
      windowMs: 60_000,
      max: 15,
    })
    if (!userRl.allowed) {
      return rateLimitErrorResponse(
        "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.",
        userRl.retryAfterSeconds
      )
    }

    const res = await fetch(
      `${targetTenant.apiBase}/api/zma/internal/link-confirm`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify({
          zalo_user_id: identity.id,
          ...(identity.name ? { zalo_name: identity.name } : {}),
          confirm_ticket: confirmTicket,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      }
    )

    const parsed = await readBackendJson(res)

    if (!res.ok) {
      return forwardBackendError(
        res,
        parsed,
        targetTenant,
        "Không xác nhận được liên kết hồ sơ nhân viên."
      )
    }

    if (
      !parsed ||
      typeof parsed.token !== "string" ||
      !parsed.token ||
      !parsed.employee ||
      typeof parsed.employee !== "object"
    ) {
      return zmaJson(
        {
          code: "BACKEND_INVALID_RESPONSE",
          tenant_id: targetTenant.id,
          error: "Máy chủ đơn vị trả về dữ liệu phiên không hợp lệ.",
        },
        { status: 502 }
      )
    }

    clearZaloLinkGuard(identity.id)

    const pub = toPublicTenant(targetTenant)
    const linkedTenants = await collectLinkedTenants(
      targetTenant,
      allTenants,
      secret,
      identity.id
    )

    return zmaJson({
      mode: "authenticated",
      tenant: pub,
      apiBase: targetTenant.apiBase,
      token: parsed.token,
      employee: parsed.employee,
      linkedTenants,
      matches: [
        {
          tenant: pub,
          apiBase: targetTenant.apiBase,
          token: parsed.token,
          employee: parsed.employee,
        },
      ],
    })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link-confirm error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
